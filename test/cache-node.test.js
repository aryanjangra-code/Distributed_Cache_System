'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { createCacheNode, PROTOCOL_LIMITS } = require('../cache-node');

const silentLogger = { log() {}, error() {} };

function createLineClient(port, host = '127.0.0.1') {
    const socket = net.createConnection({ port, host });
    const pending = new Map();
    const unkeyed = [];
    let buffer = '';

    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
        buffer += chunk;
        while (true) {
            const idx = buffer.indexOf('\n');
            if (idx === -1) break;
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            if (!line) continue;

            const msg = JSON.parse(line);
            if (msg.id === null || msg.id === undefined) {
                const waiter = unkeyed.shift();
                if (waiter) waiter(msg);
            } else {
                const waiter = pending.get(msg.id);
                if (waiter) {
                    pending.delete(msg.id);
                    waiter(msg);
                }
            }
        }
    });

    const connected = new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
    });

    function send(payload) {
        return new Promise((resolve, reject) => {
            if (socket.destroyed) return reject(new Error('socket closed'));
            pending.set(payload.id, resolve);
            socket.write(`${JSON.stringify(payload)}\n`);
        });
    }

    function sendRaw(rawLine) {
        return new Promise((resolve, reject) => {
            if (socket.destroyed) return reject(new Error('socket closed'));
            unkeyed.push(resolve);
            socket.write(rawLine);
        });
    }

    async function close() {
        if (!socket.destroyed) {
            socket.end();
            await new Promise((resolve) => socket.once('close', resolve));
        }
    }

    return { socket, connected, send, sendRaw, close };
}

async function withNode(options, fn) {
    const node = createCacheNode({
        nodeId: 'test-node',
        port: 0,
        logger: silentLogger,
        ...options
    });
    const addr = await node.start();
    try {
        return await fn(node, addr);
    } finally {
        await node.close();
    }
}

test('PING, SET, GET, HAS, DEL, FLUSH, and opaque string storage', async () => {
    await withNode({ nodeId: 'node-a' }, async (_node, addr) => {
        const client = createLineClient(addr.port);
        await client.connected;

        try {
            const ping = await client.send({ id: 1, cmd: 'PING' });
            assert.deepEqual(ping, { id: 1, ok: true, nodeId: 'node-a' });

            const miss = await client.send({ id: 2, cmd: 'GET', key: 'missing' });
            assert.deepEqual(miss, { id: 2, ok: true, hit: false });

            // Value is stored as an opaque string (including newlines escaped inside JSON).
            const payload = JSON.stringify([{ id: 7, text: 'line1\nline2' }]);
            const setRes = await client.send({ id: 3, cmd: 'SET', key: 'k1', value: payload });
            assert.deepEqual(setRes, { id: 3, ok: true });

            // HAS checks presence without incrementing hit stats.
            const hasYes = await client.send({ id: 4, cmd: 'HAS', key: 'k1' });
            assert.deepEqual(hasYes, { id: 4, ok: true, has: true });
            const statsBeforeGet = await client.send({ id: 5, cmd: 'STATS' });
            assert.equal(statsBeforeGet.stats.hits, 0);

            const hit = await client.send({ id: 6, cmd: 'GET', key: 'k1' });
            assert.deepEqual(hit, { id: 6, ok: true, hit: true, value: payload });

            const delYes = await client.send({ id: 7, cmd: 'DEL', key: 'k1' });
            assert.deepEqual(delYes, { id: 7, ok: true, deleted: true });
            const delNo = await client.send({ id: 8, cmd: 'DEL', key: 'k1' });
            assert.deepEqual(delNo, { id: 8, ok: true, deleted: false });

            await client.send({ id: 9, cmd: 'SET', key: 'k2', value: 'v2' });
            await client.send({ id: 10, cmd: 'SET', key: 'k3', value: 'v3' });
            const flushed = await client.send({ id: 11, cmd: 'FLUSH' });
            assert.deepEqual(flushed, { id: 11, ok: true, removed: 2 });
        } finally {
            await client.close();
        }
    });
});

test('ENTRIES, STATS, RESIZE, and LRU capacity eviction', async () => {
    await withNode({ nodeId: 'node-b', capacity: 2 }, async (_node, addr) => {
        const client = createLineClient(addr.port);
        await client.connected;

        try {
            await client.send({ id: 1, cmd: 'SET', key: 'a', value: 'alpha' });
            await client.send({ id: 2, cmd: 'SET', key: 'b', value: 'beta' });
            await client.send({ id: 3, cmd: 'GET', key: 'a' }); // 'a' becomes MRU, 'b' is LRU
            await client.send({ id: 4, cmd: 'SET', key: 'c', value: 'gamma' }); // evicts 'b'

            assert.equal((await client.send({ id: 5, cmd: 'GET', key: 'b' })).hit, false);

            const entriesDefault = await client.send({ id: 6, cmd: 'ENTRIES' });
            assert.equal(entriesDefault.entries.length, 2);
            assert.equal(entriesDefault.entries[0].key, 'c');
            assert.equal(entriesDefault.entries[0].preview, 'gamma');
            assert.equal(entriesDefault.entries[0].value, undefined);

            const entriesWithVal = await client.send({
                id: 7,
                cmd: 'ENTRIES',
                limit: 1,
                includeValues: true
            });
            assert.equal(entriesWithVal.entries.length, 1);
            assert.equal(entriesWithVal.entries[0].value, 'gamma');

            const statsRes = await client.send({ id: 8, cmd: 'STATS' });
            assert.equal(statsRes.ok, true);
            assert.equal(statsRes.stats.nodeId, 'node-b');
            assert.equal(statsRes.stats.evictions, 1);
            assert.equal(statsRes.stats.hits, 1);
            assert.equal(statsRes.stats.misses, 1);
            assert.equal(statsRes.stats.openConnections, 1);
            assert.equal(typeof statsRes.stats.opsPerSec, 'number');

            const resizeRes = await client.send({
                id: 9,
                cmd: 'RESIZE',
                capacity: 1,
                maxBytes: 1024
            });
            assert.equal(resizeRes.ok, true);
            assert.equal(resizeRes.capacity, 1);
            assert.equal(resizeRes.maxBytes, 1024);
            assert.deepEqual(resizeRes.evicted, ['a']);
        } finally {
            await client.close();
        }
    });
});

test('TTL expiry works both lazily on GET and eagerly via background sweeper', async () => {
    let fakeNow = 1000;
    await withNode(
        {
            ttlMs: 100,
            sweepIntervalMs: 25,
            now: () => fakeNow
        },
        async (node, addr) => {
            const client = createLineClient(addr.port);
            await client.connected;

            try {
                await client.send({ id: 1, cmd: 'SET', key: 'short', value: 's' });
                await client.send({ id: 2, cmd: 'SET', key: 'long', value: 'l', ttlMs: 500 });
                await client.send({ id: 3, cmd: 'SET', key: 'forever', value: 'f', ttlMs: null });

                fakeNow = 1100; // 'short' expired; wait for background sweeper to purge it
                await new Promise((r) => setTimeout(r, 60));
                assert.equal(node.lru.size, 2);

                assert.equal((await client.send({ id: 4, cmd: 'GET', key: 'short' })).hit, false);
                assert.equal((await client.send({ id: 5, cmd: 'GET', key: 'long' })).hit, true);

                fakeNow = 1500; // 'long' expires lazily on GET
                assert.equal((await client.send({ id: 6, cmd: 'GET', key: 'long' })).hit, false);
                assert.equal((await client.send({ id: 7, cmd: 'GET', key: 'forever' })).hit, true);
            } finally {
                await client.close();
            }
        }
    );
});

test('byte cap enforces VALUE_TOO_LARGE and LRU eviction without clobbering existing key', async () => {
    await withNode({ capacity: 10, maxBytes: 20 }, async (_node, addr) => {
        const client = createLineClient(addr.port);
        await client.connected;

        try {
            await client.send({ id: 1, cmd: 'SET', key: 'small', value: '1234' });

            // Over node maxBytes -> VALUE_TOO_LARGE and 'small' remains intact.
            const tooBigForNode = await client.send({
                id: 2,
                cmd: 'SET',
                key: 'small',
                value: '123456789012345678901'
            });
            assert.equal(tooBigForNode.ok, false);
            assert.equal(tooBigForNode.error.code, 'VALUE_TOO_LARGE');
            assert.equal((await client.send({ id: 3, cmd: 'GET', key: 'small' })).value, '1234');

            // Over 64 KB protocol cap -> VALUE_TOO_LARGE.
            const over64k = await client.send({
                id: 4,
                cmd: 'SET',
                key: 'huge',
                value: 'x'.repeat(PROTOCOL_LIMITS.MAX_VALUE_BYTES + 1)
            });
            assert.equal(over64k.ok, false);
            assert.equal(over64k.error.code, 'VALUE_TOO_LARGE');

            // Fits individually, but forces byte-cap eviction of older keys.
            await client.send({ id: 5, cmd: 'SET', key: 'b', value: '1234567890' });
            await client.send({ id: 6, cmd: 'SET', key: 'c', value: '1234567890' });
            const stats = (await client.send({ id: 7, cmd: 'STATS' })).stats;
            assert.ok(stats.bytesUsed <= 20);
            assert.equal((await client.send({ id: 8, cmd: 'GET', key: 'small' })).hit, false);
        } finally {
            await client.close();
        }
    });
});

test('protocol error cases: malformed JSON, bad fields, unknown command, invalid TTL', async () => {
    await withNode({}, async (_node, addr) => {
        const client = createLineClient(addr.port);
        await client.connected;

        try {
            const badJson = await client.sendRaw('{not valid json\n');
            assert.equal(badJson.id, null);
            assert.equal(badJson.ok, false);
            assert.equal(badJson.error.code, 'BAD_REQUEST');

            const nonObj = await client.sendRaw('[1,2,3]\n');
            assert.equal(nonObj.error.code, 'BAD_REQUEST');

            const badId = await client.sendRaw('{"id":-1,"cmd":"PING"}\n');
            assert.equal(badId.error.code, 'BAD_REQUEST');

            const unknown = await client.send({ id: 1, cmd: 'NOPE' });
            assert.equal(unknown.error.code, 'UNKNOWN_COMMAND');

            const emptyKey = await client.send({ id: 2, cmd: 'GET', key: '' });
            assert.equal(emptyKey.error.code, 'BAD_REQUEST');

            const longKey = await client.send({
                id: 3,
                cmd: 'GET',
                key: 'k'.repeat(PROTOCOL_LIMITS.MAX_KEY_BYTES + 1)
            });
            assert.equal(longKey.error.code, 'BAD_REQUEST');

            const nonStringVal = await client.send({ id: 4, cmd: 'SET', key: 'k', value: { a: 1 } });
            assert.equal(nonStringVal.error.code, 'BAD_REQUEST');

            const badTtlZero = await client.send({
                id: 5,
                cmd: 'SET',
                key: 'k',
                value: 'v',
                ttlMs: 0
            });
            assert.equal(badTtlZero.error.code, 'INVALID_TTL');

            const badTtlStr = await client.send({
                id: 6,
                cmd: 'SET',
                key: 'k',
                value: 'v',
                ttlMs: '100'
            });
            assert.equal(badTtlStr.error.code, 'INVALID_TTL');

            const badResize = await client.send({ id: 7, cmd: 'RESIZE' });
            assert.equal(badResize.error.code, 'BAD_REQUEST');

            const badEntriesLimit = await client.send({ id: 8, cmd: 'ENTRIES', limit: 9999 });
            assert.equal(badEntriesLimit.error.code, 'BAD_REQUEST');
        } finally {
            await client.close();
        }
    });
});

test('AUTH enforces shared secret when configured and rejects wrong or missing auth', async () => {
    await withNode({ secret: 'top-secret-key' }, async (_node, addr) => {
        const client = createLineClient(addr.port);
        await client.connected;

        try {
            const unauthPing = await client.send({ id: 1, cmd: 'PING' });
            assert.equal(unauthPing.ok, false);
            assert.equal(unauthPing.error.code, 'UNAUTHORIZED');

            const wrongAuth = await client.send({ id: 2, cmd: 'AUTH', secret: 'wrong' });
            assert.equal(wrongAuth.ok, false);
            assert.equal(wrongAuth.error.code, 'UNAUTHORIZED');

            const rightAuth = await client.send({ id: 3, cmd: 'AUTH', secret: 'top-secret-key' });
            assert.deepEqual(rightAuth, { id: 3, ok: true });

            const authedPing = await client.send({ id: 4, cmd: 'PING' });
            assert.equal(authedPing.ok, true);
        } finally {
            await client.close();
        }
    });
});

test('TCP framing handles split chunks, batched frames, and rejects oversized lines', async () => {
    await withNode({}, async (_node, addr) => {
        const socket = net.createConnection({ port: addr.port, host: '127.0.0.1' });
        await new Promise((resolve) => socket.once('connect', resolve));

        const lines = [];
        let rx = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
            rx += chunk;
            while (true) {
                const idx = rx.indexOf('\n');
                if (idx === -1) break;
                lines.push(JSON.parse(rx.slice(0, idx)));
                rx = rx.slice(idx + 1);
            }
        });

        // 1. Send one request split across two TCP writes (with \r\n).
        const msg = '{"id":10,"cmd":"PING"}';
        socket.write(msg.slice(0, 10));
        await new Promise((r) => setTimeout(r, 15));
        socket.write(`${msg.slice(10)}\r\n`);

        // 2. Send two commands in a single chunk.
        socket.write('{"id":11,"cmd":"SET","key":"x","value":"1"}\n{"id":12,"cmd":"GET","key":"x"}\n');

        await new Promise((r) => setTimeout(r, 40));
        assert.equal(lines.length, 3);
        assert.deepEqual(lines.map((l) => l.id), [10, 11, 12]);
        assert.equal(lines[2].value, '1');

        // 3. Send an oversized line (> 128 KB) without waiting -> node must close socket.
        const closedPromise = new Promise((resolve) => socket.once('close', resolve));
        socket.write('a'.repeat(PROTOCOL_LIMITS.MAX_REQUEST_LINE_BYTES + 10));
        await closedPromise;
    });
});
