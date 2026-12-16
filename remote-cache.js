'use strict';

const { HashRing, parseNodes } = require('./hash-ring');
const { TcpCacheClient } = require('./tcp-cache-client');

const MAX_TTL_MS = 2147483647;
const MAX_CAPACITY = 100000;

function assertValidTtl(ttlMs) {
    if (
        ttlMs !== null &&
        (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS)
    ) {
        throw new RangeError(`ttlMs must be null or a positive finite number <= ${MAX_TTL_MS}`);
    }
}

class RemoteCache {
    constructor({
        nodes,
        secret = '',
        timeoutMs = 200,
        connectTimeoutMs = timeoutMs,
        vnodes = 150,
        healthCheckIntervalMs = 1000,
        healthTimeoutMs = Math.max(timeoutMs, 500),
        healthFailThreshold = 3,
        healthRecoverThreshold = 2,
        defaultTtlMs = null,
        logger = console
    }) {
        const parsedNodes = typeof nodes === 'string' ? parseNodes(nodes) : nodes;
        if (!Array.isArray(parsedNodes) || parsedNodes.length === 0) {
            throw new TypeError('RemoteCache requires at least one cache node');
        }

        this.ring = new HashRing(parsedNodes, { vnodes });
        this.secret = secret;
        this.timeoutMs = timeoutMs;
        this.connectTimeoutMs = connectTimeoutMs;
        if (!Number.isInteger(healthCheckIntervalMs) || healthCheckIntervalMs < 1) {
            throw new RangeError('healthCheckIntervalMs must be a positive integer');
        }
        this.healthCheckIntervalMs = healthCheckIntervalMs;
        this.healthTimeoutMs = healthTimeoutMs;
        this.healthFailThreshold = healthFailThreshold;
        this.healthRecoverThreshold = healthRecoverThreshold;
        assertValidTtl(defaultTtlMs);
        this.defaultTtlMs = defaultTtlMs;
        this.logger = logger;
        this.nodes = new Map(parsedNodes.map((node) => [node.id, { ...node }]));
        this.nodeHealth = new Map(parsedNodes.map((node) => [
            node.id,
            { nodeId: node.id, online: true, checkedAt: null }
        ]));
        this.clients = new Map();
        this._inflight = new Map();
        this._coalesced = 0;
        this._healthCheckPromise = null;
        this._healthCheckTimer = setInterval(() => {
            this.checkHealth().catch((error) =>
                this.logger.error(`Cache health check failed: ${error.message}`)
            );
        }, healthCheckIntervalMs);
        this._healthCheckTimer.unref();
        this._closed = false;
        this._closePromise = null;
        this._healthCounters = new Map(parsedNodes.map((node) => [
            node.id,
            { failures: 0, successes: 0 }
        ]));
        this._resizeCapacity = null;

        for (const node of parsedNodes) {
            this.clients.set(
                node.id,
                new TcpCacheClient({
                    host: node.host,
                    port: node.port,
                    secret,
                    timeoutMs,
                    connectTimeoutMs,
                    logger
                })
            );
        }

        this.checkHealth().catch((error) =>
            this.logger.error(`Initial cache health check failed: ${error.message}`)
        );
    }

    _assertKey(key) {
        if (typeof key !== 'string' || key.length === 0) {
            throw new TypeError(`cache key must be a non-empty string, got ${typeof key}`);
        }
    }

    _clientFor(key) {
        const node = this.ownerOf(key);
        if (!node) throw new Error('No cache nodes are available');
        const client = this.clients.get(node.id);
        if (!client) throw new Error(`No TCP client exists for cache node "${node.id}"`);
        return { node, client };
    }

    ownerOf(key) {
        this._assertKey(key);
        return this.ring.getNode(key);
    }

    _syncRingMembership() {
        const activeNodes = Array.from(this.nodes.values()).filter(
            (node) => this.nodeHealth.get(node.id)?.online
        );
        const activeIds = activeNodes.map((node) => node.id).sort();
        const ringIds = Array.from(this.ring.nodes.keys()).sort();
        if (
            activeIds.length !== ringIds.length ||
            activeIds.some((nodeId, index) => nodeId !== ringIds[index])
        ) {
            this.ring.setNodes(activeNodes);
        }
    }

    checkHealth() {
        if (this._closed) {
            return Promise.reject(new Error('RemoteCache is closed'));
        }
        if (this._healthCheckPromise) return this._healthCheckPromise;

        this._healthCheckPromise = Promise.all(
            Array.from(this.nodes.entries()).map(async ([nodeId, node]) => {
                try {
                    const response = await this.clients.get(nodeId).request('PING', {}, this.healthTimeoutMs);
                    if (!response.ok || response.nodeId !== nodeId) {
                        throw new Error(
                            response.error?.message ||
                            `unexpected node identity "${response.nodeId}"`
                        );
                    }
                    const counter = this._healthCounters.get(nodeId);
                    counter.failures = 0;
                    counter.successes += 1;
                    const previous = this.nodeHealth.get(nodeId);
                    const online = previous?.online
                        ? true
                        : counter.successes >= this.healthRecoverThreshold;
                    if (online) counter.successes = 0;
                    return { nodeId, online, checkedAt: Date.now() };
                } catch (error) {
                    const previous = this.nodeHealth.get(nodeId);
                    const counter = this._healthCounters.get(nodeId);
                    counter.successes = 0;
                    counter.failures += 1;
                    const online = previous?.online
                        ? counter.failures < this.healthFailThreshold
                        : false;
                    if (previous?.online && !online) {
                        this.logger.error(`Cache node "${nodeId}" is unavailable: ${error.message}`);
                    }
                    return {
                        nodeId,
                        online,
                        checkedAt: Date.now(),
                        error: error.message
                    };
                }
            })
        ).then((health) => {
            for (const node of health) {
                const previous = this.nodeHealth.get(node.nodeId);
                this.nodeHealth.set(node.nodeId, node);
                if (!previous?.online && node.online) {
                    this.logger.log(`Cache node "${node.nodeId}" is healthy again`);
                    if (this._resizeCapacity !== null) {
                        const client = this.clients.get(node.nodeId);
                        client.request('RESIZE', { capacity: this._resizeCapacity }).catch((error) =>
                            this.logger.error(`Could not reapply cache capacity: ${error.message}`)
                        );
                    }
                }
            }
            this._syncRingMembership();
            return health;
        }).finally(() => {
            this._healthCheckPromise = null;
        });

        return this._healthCheckPromise;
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
        const effectiveTtlMs = ttlMs === undefined ? this.defaultTtlMs : ttlMs;
        assertValidTtl(effectiveTtlMs);
        const raw = JSON.stringify(value);
        if (raw === undefined) {
            throw new TypeError('value is not JSON-serializable');
        }
        try {
            const { client } = this._clientFor(key);
            const fields = { key, value: raw, ttlMs: effectiveTtlMs };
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

    async resize(newCapacity) {
        if (!Number.isInteger(newCapacity) || newCapacity < 1 || newCapacity > MAX_CAPACITY) {
            throw new RangeError(`capacity must be an integer between 1 and ${MAX_CAPACITY}`);
        }
        this._resizeCapacity = newCapacity;

        const results = await Promise.all(
            Array.from(this.clients.entries()).map(async ([nodeId, client]) => {
                try {
                    if (this.nodeHealth.get(nodeId)?.online === false) {
                        return { nodeId, ok: false, error: 'node offline' };
                    }
                    const response = await client.request('RESIZE', { capacity: newCapacity });
                    if (!response.ok) {
                        return { nodeId, ok: false, error: response.error?.message || 'request failed' };
                    }
                    return { nodeId, ok: true, response };
                } catch (error) {
                    return { nodeId, ok: false, error: error.message };
                }
            })
        );
        const successful = results.filter((result) => result.ok);
        const failedNodes = results.filter((result) => !result.ok).map((result) => ({
            nodeId: result.nodeId,
            error: result.error
        }));
        if (successful.length === 0) {
            return {
                evicted: [],
                expiredKeys: [],
                perNode: results,
                failedNodes,
                error: 'All cache nodes failed'
            };
        }
        return {
            evicted: successful.flatMap((result) => result.response.evicted || []),
            expiredKeys: successful.flatMap((result) => result.response.expiredKeys || []),
            perNode: results,
            failedNodes
        };
    }

    async setDefaultTtl(ttlMs) {
        assertValidTtl(ttlMs);
        this.defaultTtlMs = ttlMs;
    }

    async purgeExpired() {
        let purged = 0;
        const perNode = await Promise.all(Array.from(this.clients.entries()).map(async ([nodeId, client]) => {
            if (this.nodeHealth.get(nodeId)?.online === false) {
                return { nodeId, ok: false, error: 'node offline' };
            }
            try {
                const response = await client.request('PURGE_EXPIRED');
                if (response.ok) {
                    purged += response.removed || 0;
                    return { nodeId, ok: true, removed: response.removed || 0 };
                }
                return { nodeId, ok: false, error: response.error?.message || 'UNKNOWN_COMMAND' };
            } catch (error) {
                return { nodeId, ok: false, error: error.message };
            }
        }));
        return { purged, perNode, failedNodes: perNode.filter((item) => !item.ok) };
    }

    async resetStats() {
        this._coalesced = 0;
        const perNode = await Promise.all(Array.from(this.clients.entries()).map(async ([nodeId, client]) => {
            if (this.nodeHealth.get(nodeId)?.online === false) {
                return { nodeId, ok: false, error: 'node offline' };
            }
            try {
                const response = await client.request('RESET_STATS');
                if (response.ok) return { nodeId, ok: true };
                return { nodeId, ok: false, error: response.error?.message || 'UNKNOWN_COMMAND' };
            } catch (error) {
                return { nodeId, ok: false, error: error.message };
            }
        }));
        return { perNode, failedNodes: perNode.filter((item) => !item.ok) };
    }

    async keys() {
        return (await this.entries()).map((entry) => entry.key);
    }

    async entries() {
        const entries = [];
        await Promise.all(Array.from(this.clients.entries()).map(async ([nodeId, client]) => {
            try {
                const response = await client.request('ENTRIES', { includeValues: false });
                if (response.ok) {
                    entries.push(...response.entries.map((entry) => ({ ...entry, nodeId })));
                } else {
                    this.logger.error(
                        `Cache ENTRIES failed for node "${nodeId}": ${response.error?.message}`
                    );
                }
            } catch (error) {
                this.logger.error(`Cache ENTRIES failed for node "${nodeId}": ${error.message}`);
            }
        }));
        return entries;
    }

    async stats() {
        const perNode = await Promise.all(Array.from(this.clients.entries()).map(async ([nodeId, client]) => {
            try {
                const response = await client.request('STATS');
                if (!response.ok) {
                    const message = response.error?.message || 'request failed';
                    this.logger.error(`Cache STATS failed for node "${nodeId}": ${message}`);
                    return { nodeId, online: false, error: message };
                }
                return { ...response.stats, nodeId, online: true };
            } catch (error) {
                this.logger.error(`Cache STATS failed for node "${nodeId}": ${error.message}`);
                return { nodeId, online: false, error: error.message };
            }
        }));

        const onlineNodes = perNode.filter((node) => node.online);
        const size = onlineNodes.reduce((sum, node) => sum + node.size, 0);
        const capacity = onlineNodes.reduce((sum, node) => sum + node.capacity, 0);
        const hits = onlineNodes.reduce((sum, node) => sum + node.hits, 0);
        const misses = onlineNodes.reduce((sum, node) => sum + node.misses, 0);
        const lookups = hits + misses;
        const boundedNodes = onlineNodes.filter((node) => node.maxBytes !== null);
        const maxBytes = onlineNodes.length === 0
            ? null
            : boundedNodes.length !== onlineNodes.length
                ? null
                : boundedNodes.reduce((sum, node) => sum + node.maxBytes, 0);

        return {
            size,
            capacity,
            utilization: capacity === 0 ? 0 : Number(((size / capacity) * 100).toFixed(1)),
            hits,
            misses,
            lookups,
            sets: onlineNodes.reduce((sum, node) => sum + node.sets, 0),
            evictions: onlineNodes.reduce((sum, node) => sum + node.evictions, 0),
            expirations: onlineNodes.reduce((sum, node) => sum + node.expirations, 0),
            hitRate: lookups === 0 ? 0 : Number((hits / lookups).toFixed(4)),
            bytesUsed: onlineNodes.reduce((sum, node) => sum + node.bytesUsed, 0),
            maxBytes,
            defaultTtlMs: this.defaultTtlMs,
            coalesced: this._coalesced,
            inflight: this._inflight.size,
            perNode
        };
    }

    async healthSnapshot() {
        return Array.from(this.nodeHealth.values()).map((health) => ({ ...health }));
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
        if (this._closePromise) return this._closePromise;
        this._closed = true;
        clearInterval(this._healthCheckTimer);
        this._closePromise = (async () => {
            if (this._healthCheckPromise) await this._healthCheckPromise;
            await Promise.all(Array.from(this.clients.values(), (client) => client.close()));
        })();
        return this._closePromise;
    }
}

module.exports = RemoteCache;
