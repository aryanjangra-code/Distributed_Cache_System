'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');

const { createCacheNode } = require('../cache-node');
const { HashRing, parseNodes } = require('../hash-ring');
const { normalizeQuery } = require('../search');
const { createCacheFromEnv, start } = require('../server');
const { TcpCacheClient } = require('../tcp-cache-client');
const { getCorpusFingerprint } = require('../engine');

const NODE_SECRET = 'cluster-integration-secret';
const silentLogger = { log() {}, error() {} };

async function findAvailablePort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

async function waitForNodeConnectionsToClose(clients, retries = 30) {
    for (let attempt = 0; attempt < retries; attempt += 1) {
        const remaining = [];
        for (const [nodeId, client] of clients) {
            const response = await client.request('STATS');
            if (response.stats.openConnections > 1) remaining.push(nodeId);
        }
        if (remaining.length === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail('Gateway TCP connections remained open after HTTP server shutdown');
}

test('gateway cache configuration selects local or validated cluster mode', async () => {
    const local = createCacheFromEnv({});
    assert.equal(local.mode, 'local');
    assert.equal(local.lru.capacity, 50);

    const cluster = createCacheFromEnv({
        CACHE_MODE: 'cluster',
        NODES: 'a@127.0.0.1:7001,b@127.0.0.1:7002',
        NODE_SECRET,
        CACHE_NODE_TIMEOUT_MS: '350',
        CACHE_CONNECT_TIMEOUT_MS: '500',
        CACHE_VNODES: '48',
        CACHE_HEALTH_INTERVAL_MS: '25',
        CACHE_TTL_MS: '12000'
    }, silentLogger);
    try {
        assert.equal(cluster.mode, 'cluster');
        assert.equal(cluster.secret, NODE_SECRET);
        assert.equal(cluster.timeoutMs, 350);
        assert.equal(cluster.connectTimeoutMs, 500);
        assert.equal(cluster.ring.vnodes, 48);
        assert.equal(cluster.healthCheckIntervalMs, 25);
        assert.equal(cluster.defaultTtlMs, 12000);
    } finally {
        await cluster.close();
    }

    assert.throws(() => createCacheFromEnv({ CACHE_MODE: 'remote' }), /CACHE_MODE/);
    assert.throws(() => createCacheFromEnv({ CACHE_MODE: 'cluster' }), /NODES is required/);
    assert.throws(() => createCacheFromEnv({
        CACHE_MODE: 'cluster',
        NODES: 'a@127.0.0.1:7001',
        CACHE_VNODES: '0'
    }), /CACHE_VNODES/);
});

test('gateway serves searches through three cache nodes and continues on origin after node loss', async () => {
    const nodeConfigs = ['node-a', 'node-b', 'node-c'].map((id) => ({
        id,
        host: '127.0.0.1',
        port: 0
    }));
    const cacheNodes = nodeConfigs.map((node) => createCacheNode({
        nodeId: node.id,
        host: node.host,
        port: node.port,
        secret: NODE_SECRET,
        capacity: 100,
        maxBytes: 1024 * 1024,
        logger: silentLogger
    }));
    const addresses = await Promise.all(cacheNodes.map((node) => node.start()));
    addresses.forEach((address, index) => {
        nodeConfigs[index].port = address.port;
    });

    const envNames = [
        'PORT',
        'CACHE_MODE',
        'NODES',
        'NODE_SECRET',
        'CACHE_NODE_TIMEOUT_MS',
        'CACHE_CONNECT_TIMEOUT_MS',
        'CACHE_VNODES',
        'CACHE_HEALTH_INTERVAL_MS',
        'CACHE_HEALTH_FAIL_THRESHOLD',
        'CACHE_HEALTH_RECOVER_THRESHOLD',
        'CACHE_TTL_MS',
        'CACHE_CAPACITY',
        'CACHE_MAX_BYTES',
        'MONGODB_URI'
    ];
    const previousEnv = new Map(envNames.map((name) => [name, process.env[name]]));
    let gateway;
    let controlClients = [];

    try {
        process.env.PORT = String(await findAvailablePort());
        process.env.CACHE_MODE = 'cluster';
        process.env.NODES = nodeConfigs
            .map((node) => `${node.id}@${node.host}:${node.port}`)
            .join(',');
        process.env.NODE_SECRET = NODE_SECRET;
        process.env.CACHE_NODE_TIMEOUT_MS = '300';
        process.env.CACHE_CONNECT_TIMEOUT_MS = '300';
        process.env.CACHE_VNODES = '96';
        process.env.CACHE_HEALTH_INTERVAL_MS = '50';
        process.env.CACHE_HEALTH_FAIL_THRESHOLD = '1';
        process.env.CACHE_HEALTH_RECOVER_THRESHOLD = '1';
        process.env.CACHE_TTL_MS = '60000';
        delete process.env.MONGODB_URI;

        gateway = await start();
        if (!gateway.listening) await once(gateway, 'listening');
        const baseUrl = `http://127.0.0.1:${gateway.address().port}`;

        const readinessDeadline = Date.now() + 2000;
        while (Date.now() < readinessDeadline) {
            const readiness = await (await fetch(`${baseUrl}/api/stats`)).json();
            if (readiness.cache?.perNode?.every((node) => node.online)) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        const health = await (await fetch(`${baseUrl}/api/health`)).json();
        assert.equal(health.ok, true);
        assert.equal(health.cacheMode, 'cluster');
        assert.equal(health.cache.mode, 'cluster');

        const queries = ['javascript', 'react', 'node.js', 'c++', 'algorithms', 'design', 'easier'];
        const keyFor = (query) =>
            `search:v${1}:${getCorpusFingerprint()}:${normalizeQuery(query).join(' ')}`;
        const hashRing = new HashRing(parseNodes(process.env.NODES), { vnodes: 96 });
        const firstQuery = queries[0];
        const failedNodeId = hashRing.getNode(keyFor(firstQuery)).id;

        const first = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(firstQuery)}`);
        const firstBody = await first.json();
        assert.equal(first.status, 200);
        assert.equal(firstBody.meta.cache, 'MISS');
        assert.equal(firstBody.meta.routeNode, failedNodeId);
        assert.ok(firstBody.results.length > 0);

        const hit = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(firstQuery)}`);
        assert.equal((await hit.json()).meta.cache, 'HIT');

        const healthStats = await (await fetch(`${baseUrl}/api/stats`)).json();
        assert.equal(healthStats.cache.perNode.length, 3);
        assert.ok(healthStats.cache.perNode.every((node) => node.online));

        const adminClients = nodeConfigs.map((node) => new TcpCacheClient({
            host: node.host,
            port: node.port,
            secret: NODE_SECRET,
            timeoutMs: 300,
            logger: silentLogger
        }));
        controlClients = adminClients;
        await Promise.all(adminClients.map((client) => client.request('STATS')));

        const failedNodeIndex = nodeConfigs.findIndex((node) => node.id === failedNodeId);
        await cacheNodes[failedNodeIndex].close();

        const removalDeadline = Date.now() + 2000;
        let afterFailureBody;
        while (Date.now() < removalDeadline) {
            const afterFailure = await fetch(
                `${baseUrl}/api/search?q=${encodeURIComponent(firstQuery)}`
            );
            assert.equal(afterFailure.status, 200);
            afterFailureBody = await afterFailure.json();
            if (afterFailureBody.meta.routeNode !== failedNodeId) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.notEqual(afterFailureBody.meta.routeNode, failedNodeId,
            `failed node ${failedNodeId} remained in the active ring`);
        assert.equal(afterFailureBody.meta.cache, 'MISS');
        const remainingRing = new HashRing(
            nodeConfigs.filter((_node, index) => index !== failedNodeIndex),
            { vnodes: 96 }
        );
        assert.equal(afterFailureBody.meta.routeNode, remainingRing.getNode(keyFor(firstQuery)).id);
        assert.ok(afterFailureBody.results.length > 0);

        const unaffectedQuery = queries.find((query) => query !== firstQuery);
        assert.ok(unaffectedQuery);
        const unaffected = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(unaffectedQuery)}`);
        assert.equal(unaffected.status, 200);
        assert.equal((await unaffected.json()).meta.cache, 'MISS');
        const unaffectedHit = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(unaffectedQuery)}`);
        assert.equal((await unaffectedHit.json()).meta.cache, 'HIT');

        const closed = once(gateway, 'close');
        gateway.close();
        await closed;
        const remainingNodeClients = nodeConfigs
            .map((node, index) => index === failedNodeIndex ? null : [node.id, adminClients[index]])
            .filter(Boolean);
        await waitForNodeConnectionsToClose(remainingNodeClients);
        gateway = null;
    } finally {
        if (gateway?.listening) {
            const closed = once(gateway, 'close');
            gateway.close();
            await closed;
        }
        await Promise.all(controlClients.map((client) => client.close()));
        await Promise.all(cacheNodes.map((node) => node.close()));
        for (const [name, value] of previousEnv) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
});
