'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const {
    indexDocument,
    removeDocument,
    clearIndex,
    nextDocumentId,
    getIndexStats,
    getTermInfo,
    documentStore
} = require('./engine');
const { search, normalizeQuery } = require('./search');
const LRUCache = require('./lru');
const AsyncCache = require('./cache');
const { createMongoDocumentStore } = require('./mongo-store');
const RemoteCache = require('./remote-cache');

const MAX_QUERY_LENGTH = 200;
const DEFAULT_PAGE = 1;
const MAX_PAGE = 100000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_CACHE_VALUE_BYTES = 64 * 1024;
const MAX_CACHED_RESULT_POINTERS = 500;
let cacheCorpusVersion = 1;

// ---------- Corpus loading ----------

function validateCorpus(corpus) {
    if (!Array.isArray(corpus)) {
        throw new Error('Corpus must be a JSON array of documents');
    }

    const seenIds = new Set();
    corpus.forEach((doc, idx) => {
        if (doc === null || typeof doc !== 'object') {
            throw new Error(`corpus[${idx}] is not an object`);
        }
        if (doc.id === undefined || doc.id === null) {
            throw new Error(`corpus[${idx}] is missing id`);
        }
        if (typeof doc.title !== 'string' || typeof doc.text !== 'string') {
            throw new Error(`corpus[${idx}] (id ${doc.id}) must have string "title" and "text"`);
        }
        if (seenIds.has(doc.id)) {
            throw new Error(`corpus[${idx}] has duplicate id ${doc.id}`);
        }
        seenIds.add(doc.id);
    });

    return corpus;
}

function loadCorpus(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    return validateCorpus(JSON.parse(raw));
}

async function loadStartupCorpus(filePath, documentRepository) {
    if (!documentRepository) return loadCorpus(filePath);
    return validateCorpus(await documentRepository.loadDocuments());
}

async function bumpCacheCorpusVersion(documentRepository) {
    cacheCorpusVersion += 1;
    if (documentRepository && typeof documentRepository.saveCacheCorpusVersion === 'function') {
        await documentRepository.saveCacheCorpusVersion(cacheCorpusVersion);
    }
}

// ---------- Helpers ----------

function parsePositiveInt(value, fallback, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(n, max);
}

function roundMs(ms) {
    return Number(ms.toFixed(3));
}

function hydratePointers(pointers) {
    const hydrated = [];
    for (const pointer of pointers) {
        const doc = documentStore.get(pointer.id);
        if (!doc) continue;
        hydrated.push({
            id: doc.id,
            title: doc.title,
            text: doc.text,
            score: pointer.score,
            matchedTerms: pointer.matchedTerms || []
        });
    }
    return hydrated;
}

// ---------- Express App Factory ----------

function buildApp(
    cache,
    {
        searchRateLimit = 60,
        apiRateLimit = 120,
        logger = console,
        documentRepository = null,
        cacheMode = cache.mode || 'local',
        adminToken = process.env.ADMIN_TOKEN || '',
        corsOrigins = process.env.CORS_ORIGINS || ''
    } = {}
) {
    const app = express();
    const allowedOrigins = corsOrigins
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
    app.use(cors(allowedOrigins.length
        ? {
            origin(origin, callback) {
                if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
                return callback(new Error('Origin is not allowed'));
            }
        }
        : {}));
    app.use(express.json({ limit: '1mb' }));

    const requireAdmin = (req, res, next) => {
        if (!adminToken) return next();
        if (req.get('x-admin-token') === adminToken) return next();
        return res.status(401).json({ error: 'Admin authentication required' });
    };

    const startedAt = Date.now();

    const searchLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: searchRateLimit,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many requests. Please try again later.' }
    });

    const apiLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: apiRateLimit,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many requests. Please try again later.' }
    });

    // Search endpoint: caches full ranked ID+score pointers keyed by sorted tokens.
    app.get('/api/search', searchLimiter, async (req, res) => {
        const started = performance.now();
        const page = parsePositiveInt(req.query.page, DEFAULT_PAGE, MAX_PAGE);
        const limit = parsePositiveInt(req.query.limit, DEFAULT_LIMIT, MAX_LIMIT);
        const rawQuery = req.query.q;
        const bypass = req.query.bypass === '1' || req.query.bypass === 'true';

        const emptyResponse = (cacheStatus = 'MISS', cacheKey = '') =>
            res.json({
                totalResults: 0,
                page,
                totalPages: 0,
                limit,
                results: [],
                meta: {
                    cache: cacheStatus,
                    cacheKey,
                    routeNode: null,
                    tokens: [],
                    latencyMs: roundMs(performance.now() - started),
                    bypassed: bypass
                }
            });

        if (rawQuery === undefined || rawQuery === '') {
            return emptyResponse();
        }
        if (typeof rawQuery !== 'string') {
            return res.status(400).json({ error: "Query parameter 'q' must be a single string." });
        }
        if (rawQuery.length > MAX_QUERY_LENGTH) {
            return res
                .status(400)
                .json({ error: `Query is too long (max ${MAX_QUERY_LENGTH} characters).` });
        }

        const tokens = normalizeQuery(rawQuery);
        if (tokens.length === 0) {
            return emptyResponse();
        }

        const cacheKey = `search:v${cacheCorpusVersion}:${tokens.join(' ')}`;
        const owner = typeof cache.ownerOf === 'function' ? cache.ownerOf(cacheKey) : null;
        let ranked;
        let totalResults;
        let status;
        const compactRanked = (rankedResults) => ({
            totalResults: rankedResults.length,
            pointers: rankedResults.slice(0, MAX_CACHED_RESULT_POINTERS)
        });

        if (bypass) {
            const allRanked = search(rawQuery);
            const compact = compactRanked(allRanked);
            ranked = compact.pointers;
            totalResults = compact.totalResults;
            await cache.set(cacheKey, compact);
            status = 'bypass';
        } else {
            const result = await cache.getOrCompute(cacheKey, () =>
                compactRanked(search(rawQuery))
            );
            const cached = result.value;
            if (cached && Array.isArray(cached.pointers)) {
                ranked = cached.pointers;
                totalResults = cached.totalResults;
            } else {
                ranked = cached;
                totalResults = cached.length;
            }
            status = result.status;
        }

        const startIndex = (page - 1) * limit;
        const pagePointers = ranked.slice(startIndex, startIndex + limit);
        const results = hydratePointers(pagePointers);
        const latencyMs = roundMs(performance.now() - started);

        logger.log(
            `Cache ${status.toUpperCase()} route=${owner?.id || 'local'}: ` +
            `${JSON.stringify(cacheKey)} (${latencyMs}ms)`
        );

        res.set('X-Cache', status.toUpperCase());
        return res.json({
            totalResults,
            page,
            totalPages: Math.ceil(ranked.length / limit),
            limit,
            results,
            meta: {
                cache: status.toUpperCase(),
                cacheKey,
                routeNode: owner?.id ?? null,
                tokens,
                latencyMs,
                bypassed: bypass
            }
        });
    });

    // Health check
    app.get('/api/health', async (_req, res) => {
        const cacheStats = await cache.stats();
        res.json({
            ok: true,
            uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
            documents: documentStore.size,
            storage: documentRepository ? 'mongodb' : 'local',
            cacheMode,
            cache: {
                size: cacheStats.size,
                capacity: cacheStats.capacity,
                mode: cacheMode
            }
        });
    });

    // Overall engine + cache metrics
    app.get('/api/stats', apiLimiter, async (_req, res) => {
        res.json({
            uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
            documents: documentStore.size,
            storage: documentRepository ? 'mongodb' : 'local',
            cacheMode,
            index: getIndexStats(),
            cache: await cache.stats()
        });
    });

    // Cache inspector & controls
    app.get('/api/cache', apiLimiter, async (_req, res) => {
        const [stats, entries] = await Promise.all([cache.stats(), cache.entries()]);
        res.json({ stats, entries });
    });

    app.post('/api/cache', apiLimiter, requireAdmin, async (req, res) => {
        const { key, value, ttlMs } = req.body ?? {};
        if (typeof key !== 'string' || !key.trim()) {
            return res.status(400).json({ error: 'key must be a non-empty string' });
        }
        if (value === undefined) {
            return res.status(400).json({ error: 'value is required' });
        }

        let serialized;
        try {
            serialized = JSON.stringify(value);
        } catch {
            return res.status(400).json({ error: 'value must be JSON-serializable' });
        }
        if (serialized === undefined) {
            return res.status(400).json({ error: 'value must be JSON-serializable' });
        }

        const sizeBytes = Buffer.byteLength(serialized, 'utf8');
        if (sizeBytes > MAX_CACHE_VALUE_BYTES) {
            return res
                .status(413)
                .json({ error: `Entry exceeds 64 KB limit (${sizeBytes} bytes)` });
        }

        let parsedTtl;
        if (ttlMs !== undefined) {
            if (ttlMs !== null && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0)) {
                return res.status(400).json({ error: 'ttlMs must be null or a positive number' });
            }
            parsedTtl = ttlMs;
        }

        const cleanKey = key.trim();
        const result = await cache.set(cleanKey, value, parsedTtl);
        if (result && result.stored === false) {
            return res
                .status(413)
                .json({ error: `Entry exceeds cache maxBytes (${sizeBytes} bytes)` });
        }
        const { evicted, expiredKeys } = result;
        return res.status(201).json({
            ok: true,
            key: cleanKey,
            sizeBytes,
            evicted,
            expiredKeys,
            stats: await cache.stats()
        });
    });

    app.patch('/api/cache', apiLimiter, requireAdmin, async (req, res) => {
        const { capacity, defaultTtlMs, purgeExpired, resetStats } = req.body ?? {};
        let resized = { evicted: [], expiredKeys: [] };

        if (capacity !== undefined) {
            if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000) {
                return res
                    .status(400)
                    .json({ error: 'capacity must be an integer between 1 and 100000' });
            }
            resized = await cache.resize(capacity);
        }

        if (defaultTtlMs !== undefined) {
            if (
                defaultTtlMs !== null &&
                (typeof defaultTtlMs !== 'number' || !Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0)
            ) {
                return res
                    .status(400)
                    .json({ error: 'defaultTtlMs must be null or a positive number' });
            }
            await cache.setDefaultTtl(defaultTtlMs);
        }

        if (resetStats === true) {
            await cache.resetStats();
        }

        const purged = purgeExpired === true ? await cache.purgeExpired() : 0;

        return res.json({
            ok: true,
            purged,
            evicted: resized.evicted,
            expiredKeys: resized.expiredKeys,
            stats: await cache.stats()
        });
    });

    app.delete('/api/cache', apiLimiter, requireAdmin, async (req, res) => {
        const key = req.query.key;
        if (typeof key === 'string' && key.length > 0) {
            const deleted = await cache.delete(key);
            return res.json({ ok: true, deleted, key, stats: await cache.stats() });
        }
        const flushed = await cache.clear();
        return res.json({ ok: true, flushed, stats: await cache.stats() });
    });

    // Document corpus & inverted index management (write-through cache invalidation)
    app.get('/api/documents', apiLimiter, (req, res) => {
        const term = typeof req.query.term === 'string' ? req.query.term.trim() : '';
        const documents = Array.from(documentStore.values()).sort((a, b) =>
            a.id < b.id ? 1 : a.id > b.id ? -1 : 0
        );
        return res.json({
            stats: getIndexStats(),
            documents,
            termDetail: term ? getTermInfo(term) : null
        });
    });

    app.post('/api/documents', apiLimiter, requireAdmin, async (req, res) => {
        const { title, text } = req.body ?? {};
        const cleanTitle = typeof title === 'string' ? title.trim() : '';
        const cleanText = typeof text === 'string' ? text.trim() : '';

        if (cleanTitle.length < 1 || cleanTitle.length > 200) {
            return res.status(400).json({ error: 'title must be 1-200 characters' });
        }
        if (cleanText.length < 1 || cleanText.length > 5000) {
            return res.status(400).json({ error: 'text must be 1-5000 characters' });
        }

        const doc = { id: nextDocumentId(), title: cleanTitle, text: cleanText };
        if (documentRepository) {
            await documentRepository.insert(doc);
        }
        await bumpCacheCorpusVersion(documentRepository);
        indexDocument(doc);
        const invalidatedEntries = await cache.clear();

        return res.status(201).json({
            document: doc,
            stats: getIndexStats(),
            invalidatedEntries
        });
    });

    app.delete('/api/documents/:id', apiLimiter, requireAdmin, async (req, res) => {
        const rawId = req.params.id;
        const parsedId = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
        const targetId = documentStore.has(parsedId) ? parsedId : rawId;

        if (!documentStore.has(targetId)) {
            return res.status(404).json({ error: `Document ${rawId} not found` });
        }

        if (documentRepository && !(await documentRepository.delete(targetId))) {
            return res.status(404).json({ error: `Document ${rawId} not found` });
        }
        await bumpCacheCorpusVersion(documentRepository);
        removeDocument(targetId);
        const invalidatedEntries = await cache.clear();
        return res.json({
            ok: true,
            removedId: targetId,
            stats: getIndexStats(),
            invalidatedEntries
        });
    });

    // API 404 fallback
    app.use('/api', (_req, res) => {
        res.status(404).json({ error: 'API endpoint not found' });
    });

    // Handle invalid JSON bodies from express.json() cleanly + generic 500 handler
    app.use((err, _req, res, next) => {
        if (err && err.type === 'entity.parse.failed') {
            return res.status(400).json({ error: 'Invalid JSON request body' });
        }
        logger.error('Unhandled error:', err);
        if (res.headersSent) return next(err);
        return res.status(500).json({ error: 'Internal server error' });
    });

    return app;
}

// ---------- Startup ----------

function readIntEnv(name, fallback, { min, max }, env = process.env) {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
    }
    return n;
}

function createCacheFromEnv(env = process.env, logger = console) {
    const mode = (env.CACHE_MODE || 'local').trim().toLowerCase();
    if (mode !== 'local' && mode !== 'cluster') {
        throw new Error(`CACHE_MODE must be "local" or "cluster", got "${env.CACHE_MODE}"`);
    }

    const ttlMs = readIntEnv('CACHE_TTL_MS', null, { min: 1, max: 2147483647 }, env);
    if (mode === 'local') {
        const capacity = readIntEnv('CACHE_CAPACITY', 50, { min: 1, max: 100000 }, env);
        const maxBytes = readIntEnv(
            'CACHE_MAX_BYTES',
            16 * 1024 * 1024,
            { min: 1, max: 2147483647 },
            env
        );
        const cache = new AsyncCache(new LRUCache(capacity, { ttlMs, maxBytes }));
        cache.mode = mode;
        return cache;
    }

    if (!env.NODES || !env.NODES.trim()) {
        throw new Error('NODES is required when CACHE_MODE=cluster');
    }
    const timeoutMs = readIntEnv(
        'CACHE_NODE_TIMEOUT_MS',
        200,
        { min: 1, max: 2147483647 },
        env
    );
    const connectTimeoutMs = readIntEnv(
        'CACHE_CONNECT_TIMEOUT_MS',
        timeoutMs,
        { min: 1, max: 2147483647 },
        env
    );
    const vnodes = readIntEnv('CACHE_VNODES', 150, { min: 1, max: 100000 }, env);
    const healthCheckIntervalMs = readIntEnv(
        'CACHE_HEALTH_INTERVAL_MS',
        1000,
        { min: 1, max: 2147483647 },
        env
    );
    const cache = new RemoteCache({
        nodes: env.NODES,
        secret: env.NODE_SECRET || '',
        timeoutMs,
        connectTimeoutMs,
        vnodes,
        healthCheckIntervalMs,
        defaultTtlMs: ttlMs,
        logger
    });
    cache.mode = mode;
    return cache;
}

async function start() {
    let port;
    let cache;
    let corpusPath;
    let corpus;
    let documentRepository;

    try {
        port = readIntEnv('PORT', 3000, { min: 1, max: 65535 });
        corpusPath = process.env.CORPUS_PATH || path.join(__dirname, 'corpus.json');

        if (process.env.MONGODB_URI) {
            documentRepository = await createMongoDocumentStore({
                uri: process.env.MONGODB_URI,
                dbName: process.env.MONGODB_DB || 'distributed_cache'
            });
            if (typeof documentRepository.loadCacheCorpusVersion === 'function') {
                cacheCorpusVersion = await documentRepository.loadCacheCorpusVersion();
            }
        }

        corpus = await loadStartupCorpus(corpusPath, documentRepository);
        clearIndex();
        corpus.forEach((doc) => indexDocument(doc));
        cache = createCacheFromEnv(process.env);
    } catch (error) {
        if (documentRepository) await documentRepository.close();
        throw new Error(`Startup failed: ${error.message}`, { cause: error });
    }

    console.log('Database size:', documentStore.size);
    console.log(
        `Successfully indexed ${corpus.length} documents from ` +
        `${documentRepository ? 'MongoDB Atlas' : corpusPath}.`
    );

    const app = buildApp(cache, { documentRepository, cacheMode: cache.mode });
    const server = app.listen(port, () =>
        console.log(`Search API Gateway running on port ${port}`)
    );

    let cleanupPromise;
    const cleanup = () => {
        if (!cleanupPromise) {
            cleanupPromise = (async () => {
                if (typeof cache.close === 'function') await cache.close();
                if (documentRepository) await documentRepository.close();
            })();
        }
        return cleanupPromise;
    };

    const shutdown = (signal) => {
        console.log(`Search API Gateway shutting down (${signal})...`);
        if (!server.listening) {
            cleanup().catch((error) =>
                console.error('Could not close gateway resources:', error.message)
            );
            return;
        }
        server.close((error) => {
            if (error) {
                console.error('Could not close HTTP server:', error.message);
                process.exitCode = 1;
            }
        });
    };

    server.on('error', (error) => {
        console.error(`Could not listen on port ${port}:`, error.message);
        process.exitCode = 1;
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        cleanup().catch((closeError) =>
            console.error('Could not close gateway resources:', closeError.message)
        );
    });
    server.on('close', () => {
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        cleanup().catch((error) =>
            console.error('Could not close gateway resources:', error.message)
        );
    });
    const onSigint = () => shutdown('SIGINT');
    const onSigterm = () => shutdown('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    return server;
}

if (require.main === module) {
    start().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    buildApp,
    createCacheFromEnv,
    loadCorpus,
    loadStartupCorpus,
    start
};
