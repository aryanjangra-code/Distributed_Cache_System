'use strict';

/**
 * LRU Cache built on a Hash Map (O(1) key lookup) + Doubly Linked List (O(1) recency tracking).
 *
 *   head <-> [most recently used] <-> ... <-> [least recently used] <-> tail
 *
 * Sentinel head/tail nodes eliminate empty-list and boundary special cases.
 * Supports optional TTL (default + per-entry), byte accounting, resizing, and
 * full inspection metadata (MRU -> LRU order) for the control-plane UI.
 */

class ListNode {
    constructor(key, value, ttlMs, now, sizeBytes) {
        this.key = key;
        this.value = value;
        this.ttlMs = ttlMs;
        this.createdAt = now;
        this.lastAccessedAt = now;
        this.expiresAt = ttlMs === null ? null : now + ttlMs;
        this.hits = 0;
        this.sizeBytes = sizeBytes;
        this.prev = null;
        this.next = null;
    }
}

function assertValidCapacity(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) {
        throw new RangeError(`LRUCache capacity must be a positive integer, got ${capacity}`);
    }
}

function assertValidTtl(ttlMs) {
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError(`ttlMs must be null or a positive finite number, got ${ttlMs}`);
    }
}

function assertValidMaxBytes(maxBytes) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
        throw new RangeError(`LRUCache maxBytes must be a positive integer, got ${maxBytes}`);
    }
}

function measureBytes(value) {
    if (typeof value === 'string') {
        return Buffer.byteLength(value, 'utf8');
    }
    try {
        const serialized = JSON.stringify(value);
        return Buffer.byteLength(serialized ?? '', 'utf8');
    } catch {
        return 0;
    }
}

class LRUCache {
    /**
     * @param {number} capacity
     * @param {{ ttlMs?: number | null, maxBytes?: number | null, now?: () => number }} [options]
     */
    constructor(capacity, { ttlMs = null, maxBytes = null, now = Date.now } = {}) {
        assertValidCapacity(capacity);
        if (ttlMs !== null) assertValidTtl(ttlMs);
        if (maxBytes !== null) assertValidMaxBytes(maxBytes);

        this.capacity = capacity;
        this.defaultTtlMs = ttlMs;
        this.maxBytes = maxBytes;
        this._now = now;

        this._map = new Map();
        this._head = new ListNode(null, null, null, 0, 0);
        this._tail = new ListNode(null, null, null, 0, 0);
        this._head.next = this._tail;
        this._tail.prev = this._head;

        this._bytesUsed = 0;
        this._hits = 0;
        this._misses = 0;
        this._sets = 0;
        this._evictions = 0;
        this._expirations = 0;
    }

    // ---- Doubly Linked List primitives (all O(1)) ----

    _unlink(node) {
        node.prev.next = node.next;
        node.next.prev = node.prev;
        node.prev = null;
        node.next = null;
    }

    _pushFront(node) {
        node.prev = this._head;
        node.next = this._head.next;
        this._head.next.prev = node;
        this._head.next = node;
    }

    _removeNode(node) {
        this._unlink(node);
        this._map.delete(node.key);
        this._bytesUsed = Math.max(0, this._bytesUsed - node.sizeBytes);
    }

    _isExpired(node, now = this._now()) {
        return node.expiresAt !== null && node.expiresAt <= now;
    }

    _liveNode(key, now = this._now()) {
        const node = this._map.get(key);
        if (node === undefined) return undefined;
        if (this._isExpired(node, now)) {
            this._removeNode(node);
            this._expirations += 1;
            return undefined;
        }
        return node;
    }

    _evictTail(now) {
        const lruNode = this._tail.prev;
        if (!lruNode || lruNode === this._head) return null;
        const key = lruNode.key;
        const expired = this._isExpired(lruNode, now);
        this._removeNode(lruNode);
        if (expired) {
            this._expirations += 1;
        } else {
            this._evictions += 1;
        }
        return { key, expired };
    }

    // ---- Public API ----

    get(key) {
        const now = this._now();
        const node = this._liveNode(key, now);
        if (node === undefined) {
            this._misses += 1;
            return undefined;
        }
        this._unlink(node);
        this._pushFront(node);
        node.hits += 1;
        node.lastAccessedAt = now;
        this._hits += 1;
        return node.value;
    }

    /** Inspect value without altering recency or hit/miss stats. */
    peek(key) {
        const node = this._liveNode(key);
        return node === undefined ? undefined : node.value;
    }

    has(key) {
        return this._liveNode(key) !== undefined;
    }

    set(key, value, ttlMs) {
        const ttl = ttlMs === undefined ? this.defaultTtlMs : ttlMs;
        if (ttl !== null) assertValidTtl(ttl);

        const now = this._now();
        const sizeBytes = measureBytes(value);
        const expiresAt = ttl === null ? null : now + ttl;
        const evicted = [];
        const expiredKeys = [];

        const existing = this._map.get(key);

        // Reject values that exceed the total byte budget before mutating/evicting existing state.
        if (this.maxBytes !== null && sizeBytes > this.maxBytes) {
            this._sets += 1;
            return { stored: false, evicted, expiredKeys };
        }

        if (existing !== undefined) {
            this._removeNode(existing);
            while (
                this.maxBytes !== null &&
                this._bytesUsed + sizeBytes > this.maxBytes
            ) {
                const removed = this._evictTail(now);
                if (!removed) break;
                if (removed.expired) expiredKeys.push(removed.key);
                else evicted.push(removed.key);
            }
            existing.value = value;
            existing.ttlMs = ttl;
            existing.expiresAt = expiresAt;
            existing.lastAccessedAt = now;
            existing.sizeBytes = sizeBytes;
            this._bytesUsed += sizeBytes;
            this._pushFront(existing);
            this._map.set(key, existing);
            this._sets += 1;
            return { stored: true, evicted, expiredKeys };
        }

        while (
            this._map.size >= this.capacity ||
            (this.maxBytes !== null && this._bytesUsed + sizeBytes > this.maxBytes)
        ) {
            const removed = this._evictTail(now);
            if (!removed) break;
            if (removed.expired) expiredKeys.push(removed.key);
            else evicted.push(removed.key);
        }

        const node = new ListNode(key, value, ttl, now, sizeBytes);
        this._map.set(key, node);
        this._pushFront(node);
        this._bytesUsed += sizeBytes;
        this._sets += 1;
        return { stored: true, evicted, expiredKeys };
    }

    delete(key) {
        const node = this._liveNode(key);
        if (node === undefined) return false;
        this._removeNode(node);
        return true;
    }

    clear() {
        const removed = this._map.size;
        this._map.clear();
        this._head.next = this._tail;
        this._tail.prev = this._head;
        this._bytesUsed = 0;
        return removed;
    }

    resize(newCapacity) {
        assertValidCapacity(newCapacity);
        this.capacity = newCapacity;
        const now = this._now();
        const evicted = [];
        const expiredKeys = [];

        while (this._map.size > this.capacity) {
            const removed = this._evictTail(now);
            if (!removed) break;
            if (removed.expired) expiredKeys.push(removed.key);
            else evicted.push(removed.key);
        }
        return { evicted, expiredKeys };
    }

    setMaxBytes(maxBytes) {
        if (maxBytes !== null) assertValidMaxBytes(maxBytes);
        this.maxBytes = maxBytes;
        if (maxBytes === null) return { evicted: [], expiredKeys: [] };

        const now = this._now();
        const evicted = [];
        const expiredKeys = [];
        while (this._bytesUsed > this.maxBytes) {
            const removed = this._evictTail(now);
            if (!removed) break;
            if (removed.expired) expiredKeys.push(removed.key);
            else evicted.push(removed.key);
        }
        return { evicted, expiredKeys };
    }

    setDefaultTtl(ttlMs) {
        if (ttlMs !== null) assertValidTtl(ttlMs);
        this.defaultTtlMs = ttlMs;
    }

    purgeExpired() {
        const now = this._now();
        let removed = 0;
        let node = this._head.next;
        while (node !== this._tail) {
            const next = node.next;
            if (this._isExpired(node, now)) {
                this._removeNode(node);
                this._expirations += 1;
                removed += 1;
            }
            node = next;
        }
        return removed;
    }

    get size() {
        return this._map.size;
    }

    keys() {
        const now = this._now();
        const result = [];
        for (let node = this._head.next; node !== this._tail; node = node.next) {
            if (!this._isExpired(node, now)) {
                result.push(node.key);
            }
        }
        return result;
    }

    /** Live entries ordered MRU -> LRU with inspection metadata for the UI. */
    entries() {
        this.purgeExpired();
        const now = this._now();
        const out = [];
        let rank = 1;
        for (let node = this._head.next; node !== this._tail; node = node.next) {
            out.push({
                key: node.key,
                rank,
                value: node.value,
                hits: node.hits,
                sizeBytes: node.sizeBytes,
                ttlMs: node.ttlMs,
                ttlRemainingMs: node.expiresAt === null ? null : Math.max(0, node.expiresAt - now),
                createdAt: new Date(node.createdAt).toISOString(),
                lastAccessedAt: new Date(node.lastAccessedAt).toISOString(),
                expiresAt: node.expiresAt === null ? null : new Date(node.expiresAt).toISOString()
            });
            rank += 1;
        }
        return out;
    }

    stats() {
        this.purgeExpired();
        const lookups = this._hits + this._misses;
        return {
            size: this._map.size,
            capacity: this.capacity,
            utilization: Number(((this._map.size / this.capacity) * 100).toFixed(1)),
            hits: this._hits,
            misses: this._misses,
            lookups,
            sets: this._sets,
            evictions: this._evictions,
            expirations: this._expirations,
            hitRate: lookups === 0 ? 0 : Number((this._hits / lookups).toFixed(4)),
            bytesUsed: this._bytesUsed,
            maxBytes: this.maxBytes,
            defaultTtlMs: this.defaultTtlMs
        };
    }

    resetStats() {
        this._hits = 0;
        this._misses = 0;
        this._sets = 0;
        this._evictions = 0;
        this._expirations = 0;
    }
}

module.exports = LRUCache;
