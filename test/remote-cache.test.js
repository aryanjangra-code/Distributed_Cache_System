'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { HashRing, parseNodes, hashPosition } = require('../hash-ring');
const { createCacheNode } = require('../cache-node');
const RemoteCache = require('../remote-cache');

test('hash ring parses membership and distributes keys evenly', () => {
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

    const threeNodeOwners = new Map();
    for (let i = 0; i < 10000; i += 1) {
        const key = `search:key:${i}`;
        threeNodeOwners.set(key, ring.getNode(key).id);
    }

    assert.equal(ring.removeNode('b'), true);
    let moved = 0;
    for (const [key, oldOwner] of threeNodeOwners) {
        const newOwner = ring.getNode(key).id;
        if (oldOwner !== newOwner) moved += 1;
    }
    const movedFraction = moved / threeNodeOwners.size;
    assert.ok(movedFraction > 0.20 && movedFraction < 0.50,
        `removal moved ${movedFraction.toFixed(4)} of keys`);

    const positions = Array.from({ length: 100 }, (_, i) =>
        hashPosition(`position-${i}`).toString()
    );
    assert.equal(new Set(positions).size, 100);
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

        const stats = await remote.stats();
        assert.equal(stats.size, 1);
        assert.equal(stats.perNode.length, 3);
    } finally {
        remote.close();
        await Promise.all(cacheNodes.map((node) => node.close()));
    }
});
