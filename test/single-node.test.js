'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { processText } = require('../processor');
const {
    indexDocument,
    removeDocument,
    clearIndex,
    getTermInfo,
    documentStore,
    documentLengths
} = require('../engine');
const { search, normalizeQuery } = require('../search');
const LRUCache = require('../lru');
const AsyncCache = require('../cache');
const { buildApp, loadCorpus, loadStartupCorpus } = require('../server');

const CORPUS_PATH = path.join(__dirname, '..', 'corpus.json');
const silentLogger = { log() {}, error() {} };

function assertDllConsistent(lru) {
    const forward = [];
    for (let node = lru._head.next; node !== lru._tail; node = node.next) {
        forward.push(node.key);
    }
    const backward = [];
    for (let node = lru._tail.prev; node !== lru._head; node = node.prev) {
        backward.push(node.key);
    }
    assert.deepEqual(forward, backward.reverse(), 'DLL forward/backward links mismatch');
    assert.equal(forward.length, lru._map.size, 'DLL length mismatches Map size');
    assert.ok(lru._map.size <= lru.capacity, 'cache exceeded capacity');
}

function resetCorpus() {
    clearIndex();
    const corpus = loadCorpus(CORPUS_PATH);
    corpus.forEach((doc) => indexDocument(doc));
    return corpus;
}

async function withServer(options, fn) {
    const cache = options.cache || new AsyncCache(new LRUCache(options.capacity || 50));
    const app = buildApp(cache, {
        logger: silentLogger,
        searchRateLimit: 1000,
        apiRateLimit: 1000,
        ...options
    });
    const server = await new Promise((resolve) => {
        const s = app.listen(0, () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
        return await fn(baseUrl, cache);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

// ============================================================================
// 1. Core Search & Engine Baseline (must remain unchanged when distributed)
// ============================================================================

test('tokenizer strips edge punctuation while keeping tech terms', () => {
    assert.deepEqual(processText('Using C++ makes this easier.'), ['using', 'c++', 'makes', 'easier']);
    assert.deepEqual(processText('Node.js C# (design) -fast-'), ['node.js', 'c#', 'design', 'fast']);
    assert.deepEqual(processText(null), []);
});

test('corpus indexing, smoothed TF-IDF, word-order invariance, and cleanup', () => {
    const corpus = resetCorpus();
    assert.equal(documentStore.size, corpus.length);

    // Every doc ends with "easier." and contains "makes".
    assert.equal(search('easier').length, corpus.length);
    const common = search('makes');
    assert.equal(common.length, corpus.length);
    assert.ok(common.every((hit) => typeof hit.score === 'number' && hit.score > 0));

    // Word order does not change search results or normalized key.
    assert.deepEqual(search('javascript design'), search('design javascript'));
    assert.deepEqual(normalizeQuery('The Design  JavaScript.'), ['design', 'javascript']);

    // Stop-word-only document stays safe (no division by zero) and cleans up cleanly on removal.
    indexDocument({ id: 9999, title: 'the and', text: 'of in' });
    assert.equal(documentLengths.get(9999), 1);
    indexDocument({ id: 9998, title: 'UniqueTokenXYZ', text: 'testing cleanup' });
    assert.equal(getTermInfo('UniqueTokenXYZ').documentFrequency, 1);

    assert.equal(removeDocument(9999), true);
    assert.equal(removeDocument(9998), true);
    assert.equal(getTermInfo('UniqueTokenXYZ').documentFrequency, 0);
    assert.equal(documentStore.size, corpus.length);
});

test('startup loads MongoDB documents without reading the local corpus', async () => {
    let loaded = false;
    const repository = {
        async loadDocuments() {
            loaded = true;
            return [{ id: 'atlas-doc', title: 'Atlas document', text: 'loaded from MongoDB' }];
        }
    };

    const corpus = await loadStartupCorpus('/path/that/does/not/exist.json', repository);
    assert.equal(loaded, true);
    assert.deepEqual(corpus, [
        { id: 'atlas-doc', title: 'Atlas document', text: 'loaded from MongoDB' }
    ]);
});

test('startup accepts an empty MongoDB collection without falling back to the local corpus', async () => {
    const repository = {
        async loadDocuments() {
            return [];
        }
    };

    const corpus = await loadStartupCorpus('/path/that/does/not/exist.json', repository);
    assert.deepEqual(corpus, []);
});

// ============================================================================
// 2. Single-Node DLL + HashMap LRU & AsyncCache Contract
//    (Tier 2 distributed nodes will reuse LRUCache and match this AsyncCache API)
// ============================================================================

test('LRUCache maintains DLL symmetry, O(1) eviction, peek, TTL, and resize', () => {
    assert.throws(() => new LRUCache(0), RangeError);
    assert.throws(() => new LRUCache(NaN), RangeError);

    let now = 1000;
    const lru = new LRUCache(2, { ttlMs: 100, now: () => now });

    lru.set('a', { v: 1 });
    lru.set('b', { v: 2 });
    assertDllConsistent(lru);

    assert.deepEqual(lru.get('a'), { v: 1 }); // 'a' becomes MRU; 'b' is LRU
    assert.deepEqual(lru.peek('b'), { v: 2 }); // peek must not refresh 'b'
    lru.set('c', { v: 3 }); // evicts 'b'

    assert.equal(lru.get('b'), undefined);
    assert.deepEqual(lru.keys(), ['c', 'a']);
    assertDllConsistent(lru);

    const entries = lru.entries();
    assert.equal(entries.length, 2);
    assert.equal(entries[0].key, 'c');
    assert.equal(entries[1].hits, 1);
    assert.ok(entries[0].sizeBytes > 0);

    now = 1100; // TTL boundary
    assert.equal(lru.get('c'), undefined);
    assert.equal(lru.stats().expirations, 2);
    assertDllConsistent(lru);

    const resized = new LRUCache(3);
    resized.set('k1', '1');
    resized.set('k2', '2');
    resized.set('k3', '3');
    assert.deepEqual(resized.resize(1).evicted, ['k1', 'k2']);
    assert.deepEqual(resized.keys(), ['k3']);
    assertDllConsistent(resized);
});

test('normalized search tokens are deduplicated and byte cap rejects or evicts entries', () => {
    assert.deepEqual(normalizeQuery('React React Node.js node.js'), ['node.js', 'react']);

    const lru = new LRUCache(10, { maxBytes: 20 });
    lru.set('small', '1234');
    assert.equal(lru.stats().bytesUsed, 4);

    lru.set('large', '123456789012345678901');
    assert.equal(lru.get('large'), undefined);
    assert.equal(lru.stats().bytesUsed, 4);

    // Oversized overwrite of an existing key must be rejected without deleting the old entry.
    const overwrite = lru.set('small', '123456789012345678901');
    assert.equal(overwrite.stored, false);
    assert.equal(lru.get('small'), '1234');
    assert.equal(lru.stats().bytesUsed, 4);

    lru.set('a', '12345678');
    lru.set('b', '12345678');
    assert.ok(lru.stats().bytesUsed <= 20);
    assertDllConsistent(lru);
});

test('AsyncCache isolates copies and coalesces concurrent misses (no stampede)', async () => {
    const cache = new AsyncCache(new LRUCache(10));
    let calls = 0;

    const results = await Promise.all(
        Array.from({ length: 8 }, () =>
            cache.getOrCompute('hot-key', async () => {
                calls += 1;
                await new Promise((r) => setTimeout(r, 10));
                return [{ id: 1, score: 0.9 }];
            })
        )
    );

    assert.equal(calls, 1);
    assert.equal(results.filter((r) => r.status === 'miss').length, 1);
    assert.equal(results.filter((r) => r.status === 'coalesced').length, 7);

    // Mutating returned object must not corrupt cached copy.
    results[0].value[0].id = 999;
    assert.equal((await cache.get('hot-key'))[0].id, 1);
});

// ============================================================================
// 3. Gateway HTTP Contract (same behavior expected once Tier 2 distributes cache)
// ============================================================================

test('gateway /api/health and /api/stats report node readiness', async () => {
    resetCorpus();
    await withServer({}, async (baseUrl) => {
        const health = await (await fetch(`${baseUrl}/api/health`)).json();
        assert.equal(health.ok, true);
        assert.equal(health.documents, 100);
        assert.equal(health.cache.capacity, 50);

        const stats = await (await fetch(`${baseUrl}/api/stats`)).json();
        assert.equal(stats.documents, 100);
        assert.equal(stats.index.documents, 100);
        assert.equal(stats.cache.size, 0);
    });
});

test('gateway /api/search handles MISS -> HIT reuse, BYPASS, pagination, and validation', async () => {
    resetCorpus();
    await withServer({}, async (baseUrl, cache) => {
        const first = await fetch(`${baseUrl}/api/search?q=JavaScript`);
        const firstBody = await first.json();
        assert.equal(first.status, 200);
        assert.equal(first.headers.get('x-cache'), 'MISS');
        assert.ok(firstBody.results.length > 0);
        assert.equal(typeof firstBody.results[0].score, 'number');

        // Equivalent query + different pagination reuses the single cached ranked list.
        const second = await fetch(`${baseUrl}/api/search?q=the%20javascript.&page=2&limit=2`);
        const secondBody = await second.json();
        assert.equal(second.headers.get('x-cache'), 'HIT');
        assert.equal(secondBody.page, 2);
        assert.equal(secondBody.results.length, 2);
        assert.equal((await cache.stats()).size, 1);

        const bypassed = await fetch(`${baseUrl}/api/search?q=JavaScript&bypass=1`);
        assert.equal(bypassed.headers.get('x-cache'), 'BYPASS');

        // Invalid queries & sanitized bounds.
        assert.equal((await fetch(`${baseUrl}/api/search?q=a&q=b`)).status, 400);
        const clamped = await (await fetch(`${baseUrl}/api/search?q=makes&page=-1&limit=999`)).json();
        assert.equal(clamped.page, 1);
        assert.equal(clamped.results.length, 50);
    });
});

test('gateway caches compact search payloads and admin mutations require a token', async () => {
    resetCorpus();
    await withServer({ adminToken: 'test-admin-secret' }, async (baseUrl, cache) => {
        const first = await fetch(`${baseUrl}/api/search?q=javascript`);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get('x-cache'), 'MISS');

        const entry = (await cache.entries()).find((item) =>
            item.key.startsWith('search:v')
        );
        assert.ok(entry);
        assert.ok(entry.value.pointers);
        assert.ok(entry.value.pointers.length <= 500);
        assert.equal(typeof entry.value.totalResults, 'number');

        const unauthorizedCache = await fetch(`${baseUrl}/api/cache`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: 'blocked', value: true })
        });
        assert.equal(unauthorizedCache.status, 401);

        const authorizedCache = await fetch(`${baseUrl}/api/cache`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-admin-token': 'test-admin-secret'
            },
            body: JSON.stringify({ key: 'allowed', value: true })
        });
        assert.equal(authorizedCache.status, 201);
    });
});

test('gateway /api/cache supports inspect, manual set, resize, delete, and flush', async () => {
    resetCorpus();
    await withServer({}, async (baseUrl) => {
        await fetch(`${baseUrl}/api/search?q=react`);

        const setRes = await fetch(`${baseUrl}/api/cache`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: 'manual:probe', value: { ok: true }, ttlMs: 60000 })
        });
        assert.equal(setRes.status, 201);

        const view = await (await fetch(`${baseUrl}/api/cache`)).json();
        assert.equal(view.entries.length, 2);
        assert.equal(view.entries[0].key, 'manual:probe');

        const patchRes = await (
            await fetch(`${baseUrl}/api/cache`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ capacity: 25 })
            })
        ).json();
        assert.equal(patchRes.stats.capacity, 25);

        const delOne = await (
            await fetch(`${baseUrl}/api/cache?key=manual%3Aprobe`, { method: 'DELETE' })
        ).json();
        assert.equal(delOne.deleted, true);

        const flushed = await (await fetch(`${baseUrl}/api/cache`, { method: 'DELETE' })).json();
        assert.equal(flushed.flushed, 1);
        assert.equal(flushed.stats.size, 0);
    });
});

test('gateway /api/documents write-through invalidates cache on add and delete', async () => {
    resetCorpus();
    await withServer({}, async (baseUrl, cache) => {
        await fetch(`${baseUrl}/api/search?q=javascript`);
        assert.equal((await cache.stats()).size, 1);

        const createdRes = await fetch(`${baseUrl}/api/documents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Quantum Shard', text: 'Consistent ring test doc.' })
        });
        assert.equal(createdRes.status, 201);
        const created = await createdRes.json();
        assert.equal(created.invalidatedEntries, 1);
        assert.equal((await cache.stats()).size, 0);

        const hitNew = await (await fetch(`${baseUrl}/api/search?q=quantum`)).json();
        assert.equal(hitNew.totalResults, 1);
        assert.equal(hitNew.results[0].id, created.document.id);

        const delRes = await fetch(`${baseUrl}/api/documents/${created.document.id}`, {
            method: 'DELETE'
        });
        assert.equal(delRes.status, 200);
        assert.equal((await cache.stats()).size, 0);

        const afterDel = await (await fetch(`${baseUrl}/api/search?q=quantum`)).json();
        assert.equal(afterDel.totalResults, 0);
    });
});

test('gateway persists document writes before changing its in-memory index', async () => {
    resetCorpus();
    const persisted = new Map();
    const repository = {
        async insert(doc) {
            persisted.set(doc.id, doc);
        },
        async delete(id) {
            return persisted.delete(id);
        }
    };

    await withServer({ documentRepository: repository }, async (baseUrl) => {
        const createdResponse = await fetch(`${baseUrl}/api/documents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Persisted title', text: 'Persisted body' })
        });
        assert.equal(createdResponse.status, 201);
        const { document } = await createdResponse.json();
        assert.deepEqual(persisted.get(document.id), document);
        assert.equal(documentStore.has(document.id), true);

        const deletedResponse = await fetch(`${baseUrl}/api/documents/${document.id}`, {
            method: 'DELETE'
        });
        assert.equal(deletedResponse.status, 200);
        assert.equal(persisted.has(document.id), false);
        assert.equal(documentStore.has(document.id), false);
    });
});

test('failed persistence leaves in-memory documents unchanged', async () => {
    resetCorpus();
    const repository = {
        async insert() {
            throw new Error('database unavailable');
        },
        async delete() {
            return false;
        }
    };
    const beforeCount = documentStore.size;

    await withServer({ documentRepository: repository }, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/documents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Do not index', text: 'Persistence failed' })
        });
        assert.equal(response.status, 500);
        assert.equal(documentStore.size, beforeCount);
    });
});

test('healthz and CORS behavior are production-safe', async () => {
    resetCorpus();
    await withServer({
        config: {
            production: true,
            corsOrigins: ['https://allowed.example'],
            trustProxy: false,
            searchRateLimit: 1000,
            apiRateLimit: 1000,
            adminAuthRateLimit: 10,
            logQueries: false,
            logLevel: 'error',
            adminToken: ''
        },
        adminToken: 'test-secret',
        corsOrigins: ['https://allowed.example']
    }, async (baseUrl) => {
        const health = await fetch(`${baseUrl}/healthz`);
        assert.equal(health.status, 200);

        const allowed = await fetch(`${baseUrl}/api/search?q=javascript`, {
            headers: { Origin: 'https://allowed.example' }
        });
        assert.equal(allowed.status, 200);
        assert.ok(allowed.headers.get('access-control-allow-origin'));

        const blocked = await fetch(`${baseUrl}/api/search?q=javascript`, {
            headers: { Origin: 'https://blocked.example' }
        });
        assert.equal(blocked.status, 403);
        assert.equal(blocked.headers.get('access-control-allow-origin'), null);

        const noOrigin = await fetch(`${baseUrl}/api/search?q=javascript`);
        assert.equal(noOrigin.status, 200);

        const preflight = await fetch(`${baseUrl}/api/cache`, {
            method: 'OPTIONS',
            headers: {
                Origin: 'https://allowed.example',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'x-admin-token'
            }
        });
        assert.equal(preflight.status, 204);
    });
});

test('admin writes fail closed in production without a token', async () => {
    resetCorpus();
    await withServer({
        adminToken: '',
        corsOrigins: [],
        config: {
            production: true,
            corsOrigins: [],
            trustProxy: false,
            searchRateLimit: 1000,
            apiRateLimit: 1000,
            adminAuthRateLimit: 10,
            logQueries: false,
            logLevel: 'error'
        }
    }, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/documents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Blocked', text: 'Blocked body' })
        });
        assert.equal(response.status, 403);
    });
});

test('GET cache entries hide values while admin values are available', async () => {
    resetCorpus();
    await withServer({
        adminToken: 'test-secret',
        corsOrigins: []
    }, async (baseUrl) => {
        await fetch(`${baseUrl}/api/cache`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-admin-token': 'test-secret'
            },
            body: JSON.stringify({ key: 'secret-key', value: { hidden: true } })
        });
        const publicView = await (await fetch(`${baseUrl}/api/cache`)).json();
        assert.equal(publicView.entries[0].value, undefined);
        const adminView = await (await fetch(
            `${baseUrl}/api/cache?values=1`,
            { headers: { 'x-admin-token': 'test-secret' } }
        )).json();
        assert.equal(adminView.entries[0].value.hidden, true);
    });
});

test('document list is paginated and search pagination handles capped and beyond-last pages', async () => {
    resetCorpus();
    await withServer({}, async (baseUrl, cache) => {
        const pageTwo = await (await fetch(`${baseUrl}/api/documents?page=2&limit=25`)).json();
        assert.equal(pageTwo.documents.length, 25);
        assert.equal(pageTwo.page, 2);
        assert.equal(pageTwo.total, 100);

        const uncapped = await (await fetch(`${baseUrl}/api/search?q=javascript&limit=10`)).json();
        assert.equal(uncapped.capped, false);

        const pointers = Array.from({ length: 500 }, (_, index) => ({
            id: index + 1,
            score: 1,
            matchedTerms: ['javascript']
        }));
        const uncappedEntry = (await cache.entries()).find((entry) =>
            entry.key.includes(':javascript')
        );
        assert.ok(uncappedEntry);
        await cache.set(uncappedEntry.key, { totalResults: 2934, pointers });
        const capped = await (await fetch(`${baseUrl}/api/search?q=javascript&limit=10&page=60`)).json();
        assert.equal(capped.totalResults, 2934);
        assert.equal(capped.totalPages, 50);
        assert.equal(capped.capped, true);
        assert.equal(capped.pointerCap, 500);
        assert.deepEqual(capped.results, []);
    });
});
