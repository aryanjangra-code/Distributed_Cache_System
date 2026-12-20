'use strict';

const net = require('node:net');
const LRUCache = require('./lru');
const { secretsMatch } = require('./secret');
const { readConfig } = require('./config');
const { createLogger } = require('./logger');

const MAX_REQUEST_LINE_BYTES = 131072; // 128 KB
const MAX_KEY_BYTES = 1024;
const MAX_VALUE_BYTES = 65536; // 64 KB
const MAX_TTL_MS = 2147483647;
const MAX_ENTRIES_LIMIT = 1000;
const DEFAULT_ENTRIES_LIMIT = 50;
const MAX_CAPACITY = 100000;
const DEFAULT_SWEEP_INTERVAL_MS = 10000;
const PREVIEW_CHARS = 180;

const PROTOCOL_LIMITS = Object.freeze({
    MAX_REQUEST_LINE_BYTES,
    MAX_KEY_BYTES,
    MAX_VALUE_BYTES,
    MAX_TTL_MS,
    MAX_ENTRIES_LIMIT,
    DEFAULT_ENTRIES_LIMIT,
    MAX_CAPACITY
});


function makeError(id, code, message) {
    return {
        id: id ?? null,
        ok: false,
        error: { code, message }
    };
}

function validateKey(key) {
    if (typeof key !== 'string' || key.length === 0) {
        return 'key must be a non-empty string';
    }
    if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) {
        return `key exceeds ${MAX_KEY_BYTES} bytes`;
    }
    return null;
}

function toPreview(str) {
    return str.length > PREVIEW_CHARS ? `${str.slice(0, PREVIEW_CHARS)}...` : str;
}

/**
 * Create a standalone shared-nothing TCP cache node wrapping LRUCache.
 * Speaks the NDJSON protocol specified in PROTOCOL.md.
 */
function createCacheNode({
    nodeId = 'node-1',
    host = '127.0.0.1',
    port = 7001,
    secret = '',
    capacity = 50,
    maxBytes = 16 * 1024 * 1024,
    ttlMs = null,
    sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
    maxConnections = 64,
    authTimeoutMs = 5000,
    idleTimeoutMs = 60000,
    maxAuthFailures = 5,
    now = Date.now,
    logger = console
} = {}) {
    if (typeof nodeId !== 'string' || !nodeId.trim()) {
        throw new TypeError('nodeId must be a non-empty string');
    }
    if (!Number.isInteger(sweepIntervalMs) || sweepIntervalMs < 1) {
        throw new RangeError(`sweepIntervalMs must be a positive integer, got ${sweepIntervalMs}`);
    }
    if (!Number.isInteger(maxConnections) || maxConnections < 1) throw new RangeError('maxConnections must be positive');

    const lru = new LRUCache(capacity, { ttlMs, maxBytes, now });
    const startedAt = now();
    const authRequired = typeof secret === 'string' && secret.length > 0;
    const sockets = new Set();

    let totalCommands = 0;
    let closing = false;
    let sweepTimer = null;

    function dispatch(req, state) {
        if (req === null || typeof req !== 'object' || Array.isArray(req)) {
            return makeError(null, 'BAD_REQUEST', 'Request must be a JSON object');
        }

        const { id, cmd } = req;
        if (!Number.isSafeInteger(id) || id < 0) {
            return makeError(null, 'BAD_REQUEST', 'Request id must be a non-negative safe integer');
        }
        if (typeof cmd !== 'string' || cmd.length === 0) {
            return makeError(id, 'BAD_REQUEST', 'cmd must be a non-empty string');
        }

        totalCommands += 1;

        // When NODE_SECRET is configured, AUTH must succeed before any other command.
        if (authRequired && !state.authenticated && cmd !== 'AUTH') {
            return makeError(id, 'UNAUTHORIZED', 'Authentication required');
        }

        try {
            switch (cmd) {
                case 'AUTH': {
                    if (!authRequired) {
                        state.authenticated = true;
                        if (state.authTimer) {
                            clearTimeout(state.authTimer);
                            state.authTimer = null;
                        }
                        return { id, ok: true };
                    }
                    if (!secretsMatch(req.secret, secret)) {
                        state.authFailures = (state.authFailures || 0) + 1;
                        if (state.authFailures >= maxAuthFailures && state.socket) {
                            state.socket.destroy();
                        }
                        return makeError(id, 'UNAUTHORIZED', 'Invalid secret');
                    }
                    state.authenticated = true;
                    return { id, ok: true };
                }

                case 'PING': {
                    return { id, ok: true, nodeId };
                }

                case 'GET': {
                    const keyError = validateKey(req.key);
                    if (keyError) return makeError(id, 'BAD_REQUEST', keyError);

                    const value = lru.get(req.key);
                    if (value === undefined) {
                        return { id, ok: true, hit: false };
                    }
                    return { id, ok: true, hit: true, value };
                }

                case 'SET': {
                    const keyError = validateKey(req.key);
                    if (keyError) return makeError(id, 'BAD_REQUEST', keyError);

                    if (typeof req.value !== 'string') {
                        return makeError(id, 'BAD_REQUEST', 'value must be a string');
                    }

                    if (req.ttlMs !== undefined && req.ttlMs !== null) {
                        if (
                            typeof req.ttlMs !== 'number' ||
                            !Number.isFinite(req.ttlMs) ||
                            req.ttlMs <= 0 ||
                            req.ttlMs > MAX_TTL_MS
                        ) {
                            return makeError(
                                id,
                                'INVALID_TTL',
                                `ttlMs must be null or a positive number <= ${MAX_TTL_MS}`
                            );
                        }
                    }

                    const valueBytes = Buffer.byteLength(req.value, 'utf8');
                    if (valueBytes > MAX_VALUE_BYTES) {
                        return makeError(
                            id,
                            'VALUE_TOO_LARGE',
                            `value exceeds ${MAX_VALUE_BYTES} bytes`
                        );
                    }
                    if (lru.maxBytes !== null && valueBytes > lru.maxBytes) {
                        return makeError(
                            id,
                            'VALUE_TOO_LARGE',
                            `value (${valueBytes} bytes) exceeds node maxBytes (${lru.maxBytes} bytes)`
                        );
                    }

                    const result = lru.set(req.key, req.value, req.ttlMs);
                    if (!result.stored) {
                        return makeError(
                            id,
                            'VALUE_TOO_LARGE',
                            `value (${valueBytes} bytes) exceeds node maxBytes`
                        );
                    }
                    return { id, ok: true };
                }

                case 'DEL': {
                    const keyError = validateKey(req.key);
                    if (keyError) return makeError(id, 'BAD_REQUEST', keyError);

                    return { id, ok: true, deleted: lru.delete(req.key) };
                }

                case 'HAS': {
                    const keyError = validateKey(req.key);
                    if (keyError) return makeError(id, 'BAD_REQUEST', keyError);

                    return { id, ok: true, has: lru.has(req.key) };
                }

                case 'FLUSH': {
                    return { id, ok: true, removed: lru.clear() };
                }

                case 'STATS': {
                    const uptimeSeconds = Math.max(0, Math.floor((now() - startedAt) / 1000));
                    const opsPerSec = Number(
                        (totalCommands / Math.max(1, uptimeSeconds)).toFixed(2)
                    );
                    return {
                        id,
                        ok: true,
                        stats: {
                            nodeId,
                            uptimeSeconds,
                            openConnections: sockets.size,
                            opsPerSec,
                            ...lru.stats()
                        }
                    };
                }

                case 'ENTRIES': {
                    let limit = DEFAULT_ENTRIES_LIMIT;
                    if (req.limit !== undefined) {
                        if (
                            !Number.isInteger(req.limit) ||
                            req.limit < 1 ||
                            req.limit > MAX_ENTRIES_LIMIT
                        ) {
                            return makeError(
                                id,
                                'BAD_REQUEST',
                                `limit must be an integer between 1 and ${MAX_ENTRIES_LIMIT}`
                            );
                        }
                        limit = req.limit;
                    }

                    let includeValues = false;
                    if (req.includeValues !== undefined) {
                        if (typeof req.includeValues !== 'boolean') {
                            return makeError(id, 'BAD_REQUEST', 'includeValues must be a boolean');
                        }
                        includeValues = req.includeValues;
                    }

                    const entries = lru
                        .entries()
                        .slice(0, limit)
                        .map((entry) => {
                            const formatted = {
                                key: entry.key,
                                rank: entry.rank,
                                preview: toPreview(entry.value),
                                hits: entry.hits,
                                sizeBytes: entry.sizeBytes,
                                ttlMs: entry.ttlMs,
                                ttlRemainingMs: entry.ttlRemainingMs,
                                createdAt: entry.createdAt,
                                lastAccessedAt: entry.lastAccessedAt,
                                expiresAt: entry.expiresAt
                            };
                            if (includeValues) {
                                formatted.value = entry.value;
                            }
                            return formatted;
                        });

                    return { id, ok: true, entries };
                }

                case 'RESIZE': {
                    const hasCapacity = req.capacity !== undefined;
                    const hasMaxBytes = req.maxBytes !== undefined;
                    if (!hasCapacity && !hasMaxBytes) {
                        return makeError(
                            id,
                            'BAD_REQUEST',
                            'RESIZE requires capacity and/or maxBytes'
                        );
                    }

                    if (hasCapacity) {
                        if (
                            !Number.isInteger(req.capacity) ||
                            req.capacity < 1 ||
                            req.capacity > MAX_CAPACITY
                        ) {
                            return makeError(
                                id,
                                'BAD_REQUEST',
                                `capacity must be an integer between 1 and ${MAX_CAPACITY}`
                            );
                        }
                    }

                    if (hasMaxBytes && req.maxBytes !== null) {
                        if (
                            !Number.isInteger(req.maxBytes) ||
                            req.maxBytes < 1 ||
                            req.maxBytes > MAX_TTL_MS
                        ) {
                            return makeError(
                                id,
                                'BAD_REQUEST',
                                `maxBytes must be null or an integer between 1 and ${MAX_TTL_MS}`
                            );
                        }
                    }

                    const evicted = [];
                    const expiredKeys = [];

                    if (hasCapacity) {
                        const resCap = lru.resize(req.capacity);
                        evicted.push(...resCap.evicted);
                        expiredKeys.push(...resCap.expiredKeys);
                    }
                    if (hasMaxBytes) {
                        const resBytes = lru.setMaxBytes(req.maxBytes);
                        evicted.push(...resBytes.evicted);
                        expiredKeys.push(...resBytes.expiredKeys);
                    }

                    return {
                        id,
                        ok: true,
                        capacity: lru.capacity,
                        maxBytes: lru.maxBytes,
                        evicted,
                        expiredKeys
                    };
                }

                case 'PURGE_EXPIRED': {
                    return { id, ok: true, removed: lru.purgeExpired() };
                }

                case 'RESET_STATS': {
                    lru.resetStats();
                    return { id, ok: true };
                }

                default: {
                    return makeError(id, 'UNKNOWN_COMMAND', `Unknown command: ${cmd}`);
                }
            }
        } catch (err) {
            logger.error(`[${nodeId}] Unexpected error handling ${cmd}:`, err);
            return makeError(id, 'INTERNAL', 'Internal node error');
        }
    }

    function sendResponse(socket, payload) {
        if (!socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify(payload)}\n`);
        }
    }

    const server = net.createServer((socket) => {
        if (closing) {
            socket.destroy();
            return;
        }
        if (sockets.size >= maxConnections) {
            socket.destroy();
            return;
        }
        sockets.add(socket);
        const connState = { authenticated: !authRequired, authFailures: 0, socket, authTimer: null };
        let buffer = Buffer.alloc(0);
        let idleTimer = setTimeout(() => socket.destroy(), idleTimeoutMs);
        idleTimer.unref();
        let authTimer = null;
        if (authRequired) {
            authTimer = setTimeout(() => socket.destroy(), authTimeoutMs);
            authTimer.unref();
            connState.authTimer = authTimer;
        }

        socket.on('data', (chunk) => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => socket.destroy(), idleTimeoutMs);
            idleTimer.unref();
            buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

            while (buffer.length > 0) {
                const nlIndex = buffer.indexOf(0x0a); // '\n' never collides with UTF-8 continuation bytes

                if (nlIndex === -1) {
                    if (buffer.length > MAX_REQUEST_LINE_BYTES) {
                        socket.destroy();
                        return;
                    }
                    break;
                }

                if (nlIndex + 1 > MAX_REQUEST_LINE_BYTES) {
                    socket.destroy();
                    return;
                }

                let lineEnd = nlIndex;
                if (lineEnd > 0 && buffer[lineEnd - 1] === 0x0d) {
                    lineEnd -= 1; // strip optional '\r'
                }

                const line = buffer.subarray(0, lineEnd).toString('utf8');
                buffer = buffer.subarray(nlIndex + 1);

                if (line.length === 0) continue;

                let parsed;
                try {
                    parsed = JSON.parse(line);
                } catch {
                    sendResponse(socket, makeError(null, 'BAD_REQUEST', 'Invalid JSON frame'));
                    continue;
                }

                const response = dispatch(parsed, connState);
                sendResponse(socket, response);
            }
        });

        socket.on('close', () => {
            sockets.delete(socket);
            clearTimeout(idleTimer);
            if (connState.authTimer) clearTimeout(connState.authTimer);
        });

        socket.on('error', (err) => {
    sockets.delete(socket);
    const quiet = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'];
    if (quiet.includes(err.code)) {
        logger.debug(`[${nodeId}] Socket closed: ${err.code}`);
    } else {
        logger.error(`[${nodeId}] Socket error: ${err.code || ''} ${err.message}`);
    }
});
    });

    function start() {
        return new Promise((resolve, reject) => {
            const onError = (err) => {
                server.removeListener('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                sweepTimer = setInterval(() => {
                    lru.purgeExpired();
                }, sweepIntervalMs);
                // Do not keep the event loop alive solely for background sweeping on shutdown.
                sweepTimer.unref();
                resolve(server.address());
            };

            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });
    }

    function close() {
        closing = true;
        if (sweepTimer) {
            clearInterval(sweepTimer);
            sweepTimer = null;
        }
        for (const socket of sockets) {
            socket.end();
        }
        return new Promise((resolve) => {
            if (!server.listening) {
                for (const socket of sockets) socket.destroy();
                resolve();
                return;
            }
            const forceTimer = setTimeout(() => {
                for (const socket of sockets) socket.destroy();
            }, 500);
            forceTimer.unref();

            server.close(() => {
                clearTimeout(forceTimer);
                resolve();
            });
        });
    }

    return {
        nodeId,
        server,
        lru,
        start,
        close
    };
}

// ---------- Env Configuration & CLI Entrypoint ----------

function readIntEnv(name, fallback, { min, max, allowNull = false } = {}) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    if (allowNull && raw.toLowerCase() === 'null') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
    }
    return n;
}

async function startNode() {
    let node;
    try {
        const config = readConfig(process.env);
        const nodeId = config.nodeId;
        const host = config.nodeHost;
        const port = config.nodePort;
        const secret = config.nodeSecret;
        const capacity = config.cacheCapacity;
        const maxBytes = config.cacheMaxBytes;
        const ttlMs = config.cacheTtlMs;
        const sweepIntervalMs = config.sweepIntervalMs;
        if (config.production) {
            const weak = new Set(['', 'dev-secret', 'shared-node-secret', 'replace-me']);
            if (!secret || secret.length < 24 || weak.has(secret.toLowerCase())) {
                throw new Error('Invalid production configuration: NODE_SECRET is required and must be strong');
            }
        }
        const nodeLogger = createLogger({
            level: config.logLevel,
            logQueries: false,
            production: config.production
        });

        node = createCacheNode({
            nodeId,
            host,
            port,
            secret,
            capacity,
            maxBytes,
            ttlMs,
            sweepIntervalMs,
            maxConnections: config.maxConnections,
            authTimeoutMs: config.authTimeoutMs,
            idleTimeoutMs: config.idleTimeoutMs,
            maxAuthFailures: config.maxAuthFailures,
            logger: nodeLogger
        });

        // Register idempotent signal handlers before advertising readiness on stdout.
        let shuttingDown = false;
        const shutdown = async (signal) => {
            if (shuttingDown) return;
            shuttingDown = true;
            nodeLogger.log(`Cache node "${node.nodeId}" shutting down`);
            await node.close();
            process.exit(0);
        };
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('SIGINT', () => shutdown('SIGINT'));

        const addr = await node.start();
        nodeLogger.log(
            `Cache node "${nodeId}" listening on tcp://${addr.address}:${addr.port} ` +
                `(capacity=${capacity}, maxBytes=${maxBytes}, auth=${secret ? 'on' : 'off'})`
        );
    } catch (err) {
        const startupLogger = createLogger({ production: process.env.NODE_ENV === 'production' });
        startupLogger.error('Cache node startup failed');
        process.exit(1);
    }

    return node;
}

if (require.main === module) {
    startNode();
}

module.exports = {
    createCacheNode,
    startNode,
    PROTOCOL_LIMITS
};
