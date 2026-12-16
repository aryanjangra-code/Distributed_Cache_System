'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const net = require('node:net');

const { HashRing, parseNodes, hashPosition } = require('../hash-ring');
const { createCacheNode } = require('../cache-node');
const RemoteCache = require('../remote-cache');
const { TcpCacheClient } = require('../tcp-cache-client');

test('TCP cache connection attempts fail within the configured connect timeout', async () => {
    const originalCreateConnection = net.createConnection;
    const socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.setKeepAlive = () => {};
    socket.destroyed = false;
    socket.destroy = (error) => {
        socket.destroyed = true;
        if (error) process.nextTick(() => socket.emit('error', error));
        process.nextTick(() => socket.emit('close'));
        return socket;
    };
    net.createConnection = () => socket;

    try {
        const client = new TcpCacheClient({
            host: 'unreachable.example',
            port: 7001,
            connectTimeoutMs: 10,
            timeoutMs: 1000,
            logger: { error() {} }
        });
        await assert.rejects(client.connect(), /connection timed out after 10ms/);
        assert.equal(client.connected, false);
    } finally {
        net.createConnection = originalCreateConnection;
    }
});

test('hash ring distributes keys evenly across nodes', () => {
    const nodes = parseNodes('a@127.0.0.1:7001,b@127.0.0.1:7002,c@127.0.0.1:7003');
    const ring = new HashRing(nodes, { vnodes: 150 });
    const counts = new Map(nodes.map((node) => [node.id, 0]));

    for (let i = 0; i < 10000; i += 1) {
        const node = ring.getNode(`search:key:${i}`);
        counts.set(node.id, counts.get(node.id) + 1);
    }

    const values = Array.from(counts.values());
    const min = Math.min(...values);
    const max = Math.max(...values);
    const spread = max - min;
    assert.ok(max / min < 1.15, `distribution spread too large: ${JSON.stringify(Object.fromEntries(counts))}`);

    const positions = Array.from({ length: 100 }, (_, i) =>
        hashPosition(`position-${i}`).toString()
    );
    assert.equal(new Set(positions).size, 100);
});

test('removing a node only moves keys that belonged to that node', () => {
    const nodes = parseNodes('a@127.0.0.1:7001,b@127.0.0.1:7002,c@127.0.0.1:7003');
    const ring = new HashRing(nodes, { vnodes: 150 });
    const threeNodeOwners = new Map();
    for (let i = 0; i < 10000; i += 1) {
        const key = `search:key:${i}`;
        threeNodeOwners.set(key, ring.getNode(key).id);
    }

    assert.equal(ring.removeNode('b'), true);
    let moved = 0;
    let initiallyOwnedByRemovedNode = 0;
    for (const [key, oldOwner] of threeNodeOwners) {
        const newOwner = ring.getNode(key).id;
        if (oldOwner === 'b') initiallyOwnedByRemovedNode += 1;
        if (oldOwner !== newOwner) {
            moved += 1;
            assert.equal(oldOwner, 'b', `${key} moved from a surviving owner`);
        }
    }
    const movedFraction = moved / threeNodeOwners.size;
    assert.equal(moved, initiallyOwnedByRemovedNode);
    assert.ok(movedFraction > 0.20 && movedFraction < 0.50,
        `removal moved ${movedFraction.toFixed(4)} of keys`);
});

test('RemoteCache uses the ring and multiplexes real TCP node processes', async () => {
    const nodes = [
        { id: 'a', host: '127.0.0.1', port: 0 },
        { id: 'b', host: '127.0.0.1', port: 0 },
        { id: 'c', host: '127.0.0.1', port: 0 }
    ];
    const cacheNodes = nodes.map((node) => createCacheNode({
        nodeId: node.id,
        host: node.host,
        port: 0,
        capacity: 100,
        maxBytes: 1024 * 1024
    }));

    const addresses = await Promise.all(cacheNodes.map((node) => node.start()));
    addresses.forEach((address, index) => {
        nodes[index].port = address.port;
    });

    const logger = { log() {}, error() {} };
    const remote = new RemoteCache({ nodes, timeoutMs: 300, logger });
    try {
        assert.equal(remote.ownerOf('shared-key').id, remote.ring.getNode('shared-key').id);
        assert.equal(await remote.get('missing'), undefined);
        await remote.set('shared-key', { id: 7, title: 'cached' }, 60000);
        assert.deepEqual(await remote.get('shared-key'), { id: 7, title: 'cached' });
        assert.equal(await remote.has('shared-key'), true);
        assert.equal(await remote.delete('shared-key'), true);
        assert.equal(await remote.has('shared-key'), false);

        let calls = 0;
        const results = await Promise.all(
            Array.from({ length: 8 }, () => remote.getOrCompute('hot-key', async () => {
                calls += 1;
                await new Promise((resolve) => setTimeout(resolve, 10));
                return { count: 1 };
            }))
        );
        assert.equal(calls, 1);
        assert.equal(results.filter((result) => result.status === 'miss').length, 1);
        assert.equal(results.filter((result) => result.status === 'coalesced').length, 7);

        await remote.setDefaultTtl(30000);
        await remote.set('default-ttl-key', { cached: true });
        const entries = await remote.entries();
        const defaultTtlEntry = entries.find((entry) => entry.key === 'default-ttl-key');
        assert.ok(defaultTtlEntry);
        assert.equal(defaultTtlEntry.ttlMs, 30000);
        assert.equal(defaultTtlEntry.nodeId, remote.ownerOf('default-ttl-key').id);
        assert.deepEqual(new Set(await remote.keys()), new Set(entries.map((entry) => entry.key)));

        const stats = await remote.stats();
        assert.equal(stats.size, 2);
        assert.equal(stats.perNode.length, 3);
        assert.equal(stats.hitRate, Number((stats.hits / stats.lookups).toFixed(4)));
        assert.equal(stats.utilization, Number(((stats.size / stats.capacity) * 100).toFixed(1)));
        assert.equal(stats.defaultTtlMs, 30000);
        assert.ok(stats.perNode.every((node) => node.online === true));

        const failedNodeId = nodes[2].id;
        const failingClient = remote.clients.get(failedNodeId);
        const originalRequest = failingClient.request;
        failingClient.request = async () => {
            throw new Error('simulated unavailable node');
        };
        const partialStats = await remote.stats();
        failingClient.request = originalRequest;
        assert.deepEqual(
            partialStats.perNode.find((node) => node.nodeId === failedNodeId),
            { nodeId: failedNodeId, online: false, error: 'simulated unavailable node' }
        );

        const resized = await remote.resize(1);
        assert.ok(Array.isArray(resized.evicted));
        assert.ok(Array.isArray(resized.expiredKeys));
        assert.equal((await remote.stats()).capacity, 3);
        await assert.rejects(remote.resize(0), RangeError);
        await remote.setDefaultTtl(null);
        assert.equal((await remote.stats()).defaultTtlMs, null);
    } finally {
        await remote.close();
        await Promise.all(cacheNodes.map((node) => node.close()));
    }
});

test('RemoteCache removes failed nodes from the ring and restores recovered nodes', async () => {
    const nodeConfigs = [
        { id: 'health-a', host: '127.0.0.1', port: 0 },
        { id: 'health-b', host: '127.0.0.1', port: 0 },
        { id: 'health-c', host: '127.0.0.1', port: 0 }
    ];
    const cacheNodes = nodeConfigs.map((node) => createCacheNode({
        nodeId: node.id,
        host: node.host,
        port: 0,
        capacity: 100,
        maxBytes: 1024 * 1024
    }));
    let replacementNode;
    const logger = { log() {}, error() {} };
    const addresses = await Promise.all(cacheNodes.map((node) => node.start()));
    addresses.forEach((address, index) => {
        nodeConfigs[index].port = address.port;
    });

    const remote = new RemoteCache({
        nodes: nodeConfigs,
        timeoutMs: 300,
        healthCheckIntervalMs: 25,
        healthFailThreshold: 1,
        healthRecoverThreshold: 1,
        logger
    });

    const waitFor = async (predicate, message) => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail(message);
    };

    try {
        await remote.checkHealth();
        const key = 'health-recovery-key';
        const originalOwner = remote.ownerOf(key).id;
        const failedIndex = nodeConfigs.findIndex((node) => node.id === originalOwner);
        await cacheNodes[failedIndex].close();

        await waitFor(
            () => !remote.ring.nodes.has(originalOwner),
            `node ${originalOwner} was not removed from the ring`
        );
        assert.notEqual(remote.ownerOf(key).id, originalOwner);

        replacementNode = createCacheNode({
            nodeId: originalOwner,
            host: nodeConfigs[failedIndex].host,
            port: nodeConfigs[failedIndex].port,
            capacity: 100,
            maxBytes: 1024 * 1024
        });
        await replacementNode.start();

        await waitFor(
            () => remote.ring.nodes.has(originalOwner),
            `node ${originalOwner} was not restored to the ring`
        );
        assert.equal(remote.ownerOf(key).id, originalOwner);
        const health = await remote.checkHealth();
        assert.ok(health.every((node) => node.online));
    } finally {
        await remote.close();
        await Promise.all([
            ...cacheNodes.map((node) => node.close()),
            ...(replacementNode ? [replacementNode.close()] : [])
        ]);
    }
});
