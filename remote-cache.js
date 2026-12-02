'use strict';

const { HashRing, parseNodes } = require('./hash-ring');
const { TcpCacheClient } = require('./tcp-cache-client');

class RemoteCache {
    constructor({
        nodes,
        secret = '',
        timeoutMs = 200,
        vnodes = 150,
        logger = console
    }) {
        const parsedNodes = typeof nodes === 'string' ? parseNodes(nodes) : nodes;
        if (!Array.isArray(parsedNodes) || parsedNodes.length === 0) {
            throw new TypeError('RemoteCache requires at least one cache node');
        }

        this.ring = new HashRing(parsedNodes, { vnodes });
        this.secret = secret;
        this.timeoutMs = timeoutMs;
        this.logger = logger;
        this.clients = new Map();
        this._inflight = new Map();
        this._coalesced = 0;

        for (const node of parsedNodes) {
            this.clients.set(
                node.id,
                new TcpCacheClient({
                    host: node.host,
                    port: node.port,
                    secret,
                    timeoutMs,
                    logger
                })
            );
        }
    }

    _assertKey(key) {
        if (typeof key !== 'string' || key.length === 0) {
            throw new TypeError(`cache key must be a non-empty string, got ${typeof key}`);
        }
    }

    _clientFor(key) {
        const node = this.ring.getNode(key);
        if (!node) throw new Error('No cache nodes are available');
        const client = this.clients.get(node.id);
        if (!client) throw new Error(`No TCP client exists for cache node "${node.id}"`);
        return { node, client };
    }

    async get(key) {
        this._assertKey(key);
        try {
            const { client } = this._clientFor(key);
            const response = await client.request('GET', { key });
            if (!response.ok) {
                this.logger.error(`Cache GET failed for ${key}: ${response.error?.message}`);
                return undefined;
            }
            if (!response.hit) return undefined;
            try {
                return JSON.parse(response.value);
            } catch {
                this.logger.error(`Cache GET returned invalid JSON for ${key}`);
                return undefined;
            }
        } catch (error) {
            this.logger.error(`Cache GET degraded to miss for ${key}: ${error.message}`);
            return undefined;
        }
    }

    async set(key, value, ttlMs) {
        this._assertKey(key);
        const raw = JSON.stringify(value);
        if (raw === undefined) {
            throw new TypeError('value is not JSON-serializable');
        }
        try {
            const { client } = this._clientFor(key);
            const fields = { key, value: raw };
            if (ttlMs !== undefined) fields.ttlMs = ttlMs;
            const response = await client.request('SET', fields);
            if (!response.ok) {
                this.logger.error(`Cache SET failed for ${key}: ${response.error?.message}`);
                return { stored: false, evicted: [], expiredKeys: [] };
            }
            return { stored: true, evicted: [], expiredKeys: [] };
        } catch (error) {
            this.logger.error(`Cache SET degraded to miss for ${key}: ${error.message}`);
            return { stored: false, evicted: [], expiredKeys: [] };
        }
    }

    async has(key) {
        this._assertKey(key);
        try {
            const { client } = this._clientFor(key);
            const response = await client.request('HAS', { key });
            return response.ok ? response.has : false;
        } catch (error) {
            this.logger.error(`Cache HAS failed for ${key}: ${error.message}`);
            return false;
        }
    }

    async delete(key) {
        this._assertKey(key);
        try {
            const { client } = this._clientFor(key);
            const response = await client.request('DEL', { key });
            return response.ok ? response.deleted : false;
        } catch (error) {
            this.logger.error(`Cache DEL failed for ${key}: ${error.message}`);
            return false;
        }
    }

    async clear() {
        let removed = 0;
        await Promise.all(Array.from(this.clients.values()).map(async (client) => {
            try {
                const response = await client.request('FLUSH');
                if (response.ok) removed += response.removed;
            } catch (error) {
                this.logger.error(`Cache FLUSH failed: ${error.message}`);
            }
        }));
        return removed;
    }

    async resize() {
        throw new Error('RemoteCache.resize() is not implemented yet');
    }

    async setDefaultTtl() {
        throw new Error('RemoteCache.setDefaultTtl() is not implemented yet');
    }

    async purgeExpired() {
        return 0;
    }

    async resetStats() {
        this._coalesced = 0;
    }

    async keys() {
        return [];
    }

    async entries() {
        const entries = [];
        await Promise.all(Array.from(this.clients.values()).map(async (client) => {
            try {
                const response = await client.request('ENTRIES', { includeValues: false });
                if (response.ok) entries.push(...response.entries);
            } catch (error) {
                this.logger.error(`Cache ENTRIES failed: ${error.message}`);
            }
        }));
        return entries;
    }

    async stats() {
        const perNode = [];
        await Promise.all(Array.from(this.clients.values()).map(async (client) => {
            try {
                const response = await client.request('STATS');
                if (response.ok) perNode.push(response.stats);
            } catch (error) {
                perNode.push({ nodeId: client === null ? 'unknown' : 'down', error: error.message });
            }
        }));

        return {
            size: perNode.reduce((sum, node) => sum + (node.size || 0), 0),
            capacity: perNode.reduce((sum, node) => sum + (node.capacity || 0), 0),
            utilization: 0,
            hits: perNode.reduce((sum, node) => sum + (node.hits || 0), 0),
            misses: perNode.reduce((sum, node) => sum + (node.misses || 0), 0),
            lookups: perNode.reduce((sum, node) => sum + (node.lookups || 0), 0),
            sets: perNode.reduce((sum, node) => sum + (node.sets || 0), 0),
            evictions: perNode.reduce((sum, node) => sum + (node.evictions || 0), 0),
            expirations: perNode.reduce((sum, node) => sum + (node.expirations || 0), 0),
            hitRate: 0,
            bytesUsed: perNode.reduce((sum, node) => sum + (node.bytesUsed || 0), 0),
            maxBytes: perNode.reduce((sum, node) => sum + (node.maxBytes || 0), 0),
            defaultTtlMs: null,
            coalesced: this._coalesced,
            inflight: this._inflight.size,
            perNode
        };
    }

    async getOrCompute(key, compute, ttlMs) {
        const cached = await this.get(key);
        if (cached !== undefined) return { value: cached, status: 'hit' };

        const running = this._inflight.get(key);
        if (running !== undefined) {
            this._coalesced += 1;
            return { value: await running, status: 'coalesced' };
        }

        const promise = (async () => {
            await undefined;
            try {
                const value = await compute();
                await this.set(key, value, ttlMs);
                return value;
            } finally {
                this._inflight.delete(key);
            }
        })();

        this._inflight.set(key, promise);
        return { value: await promise, status: 'miss' };
    }

    close() {
        for (const client of this.clients.values()) client.close();
    }
}

module.exports = RemoteCache;
