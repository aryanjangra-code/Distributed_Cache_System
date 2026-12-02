'use strict';

const crypto = require('node:crypto');

const DEFAULT_VNODES = 150;
const RING_SIZE = 2n ** 64n;

function hashPosition(value) {
    const digest = crypto.createHash('sha256').update(value, 'utf8').digest();
    return digest.readBigUInt64BE(0) % RING_SIZE;
}

function parseNodes(value) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new TypeError('NODES must be a comma-separated node list');
    }

    const nodes = [];
    const seen = new Set();
    for (const rawEntry of value.split(',')) {
        const entry = rawEntry.trim();
        if (!entry) continue;

        const match = /^([^@]+)@([^:]+):([1-9]\d*)$/.exec(entry);
        if (!match) {
            throw new Error(`Invalid NODES entry "${entry}"; expected id@host:port`);
        }

        const [, id, host, portText] = match;
        const port = Number(portText);
        if (!Number.isSafeInteger(port) || port > 65535) {
            throw new Error(`Invalid port in NODES entry "${entry}"`);
        }
        if (seen.has(id)) {
            throw new Error(`Duplicate node id "${id}" in NODES`);
        }

        seen.add(id);
        nodes.push({ id, host, port });
    }

    if (nodes.length === 0) {
        throw new Error('NODES must contain at least one node');
    }
    return nodes;
}

class HashRing {
    constructor(nodes, { vnodes = DEFAULT_VNODES } = {}) {
        if (!Number.isInteger(vnodes) || vnodes < 1) {
            throw new RangeError('vnodes must be a positive integer');
        }

        this.vnodes = vnodes;
        this.nodes = new Map();
        this.points = [];
        this.setNodes(nodes);
    }

    setNodes(nodes) {
        const normalized = nodes.map((node) => ({
            id: node.id,
            host: node.host,
            port: node.port
        }));
        const uniqueIds = new Set(normalized.map((node) => node.id));
        if (uniqueIds.size !== normalized.length) {
            throw new Error('Node ids must be unique');
        }

        this.nodes = new Map(normalized.map((node) => [node.id, node]));
        this.points = [];
        for (const node of normalized) {
            for (let i = 0; i < this.vnodes; i += 1) {
                this.points.push({
                    position: hashPosition(`${node.id}#${i}`),
                    nodeId: node.id
                });
            }
        }
        this.points.sort((a, b) =>
            a.position < b.position ? -1 : a.position > b.position ? 1 : 0
        );
    }

    removeNode(nodeId) {
        if (!this.nodes.has(nodeId)) return false;
        const remaining = Array.from(this.nodes.values()).filter((node) => node.id !== nodeId);
        this.setNodes(remaining);
        return true;
    }

    getNode(key) {
        if (typeof key !== 'string') {
            throw new TypeError('Hash ring key must be a string');
        }
        if (this.points.length === 0) return null;

        const position = hashPosition(key);
        let low = 0;
        let high = this.points.length - 1;
        while (low <= high) {
            const mid = (low + high) >>> 1;
            if (this.points[mid].position < position) {
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }

        const point = this.points[low] || this.points[0];
        return this.nodes.get(point.nodeId) || null;
    }
}

module.exports = {
    DEFAULT_VNODES,
    HashRing,
    hashPosition,
    parseNodes
};
