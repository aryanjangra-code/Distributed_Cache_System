'use strict';

/**
 * Async cache facade wrapping an LRUCache (or future consistent-hash router).
 *
 * - Stores JSON-serialized strings so callers receive fresh copies and never
 *   mutate cached payloads in-place.
 * - Provides single-flight request coalescing (`getOrCompute`) so concurrent
 *   cache misses on the same key execute `compute` only once.
 */
class AsyncCache {
    constructor(lru) {
        if (!lru) {
            throw new TypeError('AsyncCache requires an underlying cache instance');
        }
        this.lru = lru;
        this._inflight = new Map();
        this._coalesced = 0;
    }

    _assertKey(key) {
        if (typeof key !== 'string' || key.length === 0) {
            throw new TypeError(`cache key must be a non-empty string, got ${typeof key}`);
        }
    }

    _read(key) {
        this._assertKey(key);
        const raw = this.lru.get(key);
        return raw === undefined ? undefined : JSON.parse(raw);
    }

    _write(key, value, ttlMs) {
        this._assertKey(key);
        const raw = JSON.stringify(value);
        if (raw === undefined) {
            throw new TypeError('value is not JSON-serializable (undefined, function, or symbol)');
        }
        return this.lru.set(key, raw, ttlMs);
    }

    async get(key) {
        return this._read(key);
    }

    async set(key, value, ttlMs) {
        return this._write(key, value, ttlMs);
    }

    async has(key) {
        this._assertKey(key);
        return this.lru.has(key);
    }

    async delete(key) {
        this._assertKey(key);
        return this.lru.delete(key);
    }

    async clear() {
        return this.lru.clear();
    }

    async resize(newCapacity) {
        return this.lru.resize(newCapacity);
    }

    async setDefaultTtl(ttlMs) {
        this.lru.setDefaultTtl(ttlMs);
    }

    async purgeExpired() {
        return this.lru.purgeExpired();
    }

    async resetStats() {
        this.lru.resetStats();
        this._coalesced = 0;
    }

    async keys() {
        return this.lru.keys();
    }

    async entries() {
        return this.lru.entries().map((entry) => {
            let parsedValue = entry.value;
            if (typeof entry.value === 'string') {
                try {
                    parsedValue = JSON.parse(entry.value);
                } catch {
                    parsedValue = entry.value;
                }
            }
            const rawPreview = typeof entry.value === 'string'
                ? entry.value
                : JSON.stringify(entry.value) ?? '';
            return {
                key: entry.key,
                rank: entry.rank,
                hits: entry.hits,
                sizeBytes: entry.sizeBytes,
                ttlMs: entry.ttlMs,
                ttlRemainingMs: entry.ttlRemainingMs,
                createdAt: entry.createdAt,
                lastAccessedAt: entry.lastAccessedAt,
                expiresAt: entry.expiresAt,
                preview: rawPreview.length > 180 ? `${rawPreview.slice(0, 180)}...` : rawPreview,
                value: parsedValue
            };
        });
    }

    async stats() {
        return {
            ...this.lru.stats(),
            coalesced: this._coalesced,
            inflight: this._inflight.size
        };
    }

    async healthSnapshot() {
        return {
            nodeId: 'gateway-local',
            online: true,
            checkedAt: Date.now()
        };
    }

    /**
     * Cache-aside lookup with single-flight coalescing.
     * @returns {Promise<{ value: *, status: 'hit' | 'miss' | 'coalesced' }>}
     */
    async getOrCompute(key, compute, ttlMs) {
        const cached = this._read(key);
        if (cached !== undefined) {
            return { value: cached, status: 'hit' };
        }

        const running = this._inflight.get(key);
        if (running !== undefined) {
            this._coalesced += 1;
            return { value: await running, status: 'coalesced' };
        }

        const promise = (async () => {
            // Yield once so `this._inflight.set` finishes before synchronous `compute()` can throw.
            await undefined;
            try {
                const value = await compute();
                this._write(key, value, ttlMs);
                return value;
            } finally {
                this._inflight.delete(key);
            }
        })();

        this._inflight.set(key, promise);
        return { value: await promise, status: 'miss' };
    }
}

module.exports = AsyncCache;
