'use strict';

const path = require('node:path');

const MAX_INT = 2147483647;

function readInt(name, fallback, env, { min = 1, max = MAX_INT, allowNull = false } = {}) {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    if (allowNull && raw.trim().toLowerCase() === 'null') return null;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}

function normalizeOrigins(value) {
    if (typeof value !== 'string') return [];
    return Array.from(new Set(value.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean)
        .map((origin) => origin.replace(/\/+$/, ''))));
}

function parseTrustProxy(value) {
    if (value === undefined || value === '' || value.trim().toLowerCase() === 'false') return false;
    if (/^\d+$/.test(value)) {
        const hops = Number(value);
        if (!Number.isInteger(hops) || hops < 0 || hops > 128) {
            throw new Error('TRUST_PROXY must be a non-negative integer, "loopback", or comma-separated subnets');
        }
        return hops;
    }
    if (value.trim().toLowerCase() === 'loopback') return 'loopback';
    const subnets = value.split(',').map((item) => item.trim()).filter(Boolean);
    if (subnets.length === 0) {
        throw new Error('TRUST_PROXY must be a non-negative integer, "loopback", or comma-separated subnets');
    }
    return subnets;
}

function readConfig(env = process.env) {
    const production = env.NODE_ENV === 'production';
    const problems = [];
    const warnings = [];
    const nodeEnv = env.NODE_ENV || 'development';
    if (!['development', 'test', 'production'].includes(nodeEnv)) {
        problems.push('NODE_ENV must be development, test, or production');
    }

    let port;
    let cacheCapacity;
    let cacheMaxBytes;
    let cacheTtlMs;
    let timeoutMs;
    let connectTimeoutMs;
    let vnodes;
    let healthIntervalMs;
    let healthTimeoutMs;
    let healthFailThreshold;
    let healthRecoverThreshold;
    let searchLimit;
    let apiLimit;
    let adminLimit;
    let shutdownTimeoutMs;
    let mongoTimeoutMs;
    let maxConnections;
    let authTimeoutMs;
    let idleTimeoutMs;
    let maxAuthFailures;
    let nodePort;
    let sweepIntervalMs;
    let trustProxy;

    try {
        port = readInt('PORT', 3000, env, { min: 1, max: 65535 });
        cacheCapacity = readInt('CACHE_CAPACITY', 50, env, { min: 1, max: 100000 });
        cacheMaxBytes = readInt('CACHE_MAX_BYTES', 16 * 1024 * 1024, env, { min: 1, max: MAX_INT, allowNull: true });
        cacheTtlMs = readInt('CACHE_TTL_MS', null, env, { min: 1, max: MAX_INT, allowNull: true });
        timeoutMs = readInt('CACHE_NODE_TIMEOUT_MS', 200, env, { min: 1, max: MAX_INT });
        connectTimeoutMs = readInt('CACHE_CONNECT_TIMEOUT_MS', timeoutMs, env, { min: 1, max: MAX_INT });
        vnodes = readInt('CACHE_VNODES', 150, env, { min: 1, max: 100000 });
        healthIntervalMs = readInt('CACHE_HEALTH_INTERVAL_MS', 1000, env, { min: 1, max: MAX_INT });
        healthTimeoutMs = readInt('CACHE_HEALTH_TIMEOUT_MS', Math.max(timeoutMs, 500), env, { min: 1, max: MAX_INT });
        healthFailThreshold = readInt('CACHE_HEALTH_FAIL_THRESHOLD', 3, env, { min: 1, max: 100 });
        healthRecoverThreshold = readInt('CACHE_HEALTH_RECOVER_THRESHOLD', 2, env, { min: 1, max: 100 });
        searchLimit = readInt('SEARCH_RATE_LIMIT', 60, env, { min: 1, max: 100000 });
        apiLimit = readInt('API_RATE_LIMIT', 120, env, { min: 1, max: 100000 });
        adminLimit = readInt('ADMIN_AUTH_RATE_LIMIT', 10, env, { min: 1, max: 100000 });
        shutdownTimeoutMs = readInt('SHUTDOWN_TIMEOUT_MS', 10000, env, { min: 1, max: MAX_INT });
        mongoTimeoutMs = readInt('MONGODB_TIMEOUT_MS', 10000, env, { min: 1, max: MAX_INT });
        maxConnections = readInt('MAX_CONNECTIONS', 64, env, { min: 1, max: 100000 });
        authTimeoutMs = readInt('AUTH_TIMEOUT_MS', 5000, env, { min: 1, max: MAX_INT });
        idleTimeoutMs = readInt('IDLE_TIMEOUT_MS', 60000, env, { min: 1, max: MAX_INT });
        maxAuthFailures = readInt('MAX_AUTH_FAILURES', 5, env, { min: 1, max: 100 });
        nodePort = readInt('NODE_PORT', 7001, env, { min: 0, max: 65535 });
        sweepIntervalMs = readInt('SWEEP_INTERVAL_MS', 10000, env, { min: 1, max: MAX_INT });
        trustProxy = parseTrustProxy(env.TRUST_PROXY);
    } catch (error) {
        problems.push(error.message);
    }

    const cacheMode = (env.CACHE_MODE || 'local').trim().toLowerCase();
    if (!['local', 'cluster'].includes(cacheMode)) problems.push('CACHE_MODE must be local or cluster');

    const weakSecrets = new Set(['', 'dev-secret', 'shared-node-secret', 'replace-me']);
    const nodeSecret = env.NODE_SECRET || '';
    if (production && cacheMode === 'cluster') {
        if (!nodeSecret) problems.push('NODE_SECRET is required in production cluster mode');
        else if (nodeSecret.length < 24) problems.push('NODE_SECRET must be at least 24 characters');
        else if (weakSecrets.has(nodeSecret.toLowerCase())) problems.push('NODE_SECRET uses a weak placeholder');
    }

    const corsOrigins = normalizeOrigins(env.CORS_ORIGINS || '');
    if (production && corsOrigins.length === 0) problems.push('CORS_ORIGINS is required in production');

    if (production && !env.MONGODB_URI) {
        warnings.push('MONGODB_URI missing; startup will use the local corpus');
    }
    if (production && !env.ADMIN_TOKEN) {
        warnings.push('ADMIN_TOKEN missing; write endpoints are forbidden');
    }
    if (cacheMode === 'cluster' && !env.NODES) {
        problems.push('NODES is required in cluster mode');
    }

    if (problems.length > 0) {
        throw new Error(
            production
                ? `Invalid production configuration: ${problems.join('; ')}`
                : `Invalid configuration: ${problems.join('; ')}`
        );
    }

    return {
        production,
        warnings,
        nodeEnv,
        port: port ?? 3000,
        cacheMode,
        cacheCapacity: cacheCapacity ?? 50,
        cacheMaxBytes: cacheMaxBytes ?? 16 * 1024 * 1024,
        cacheTtlMs: cacheTtlMs ?? null,
        nodes: env.NODES || '',
        nodeSecret,
        nodeId: (env.NODE_ID || 'node-1').trim(),
        nodeHost: (env.NODE_HOST || '127.0.0.1').trim(),
        nodePort: nodePort ?? 7001,
        sweepIntervalMs: sweepIntervalMs ?? 10000,
        adminToken: env.ADMIN_TOKEN || '',
        corsOrigins,
        trustProxy,
        mongodbUri: env.MONGODB_URI || '',
        mongodbDb: env.MONGODB_DB || 'distributed_cache',
        corpusPath: env.CORPUS_PATH || path.join(process.cwd(), 'corpus.json'),
        searchRateLimit: searchLimit ?? 60,
        apiRateLimit: apiLimit ?? 120,
        adminAuthRateLimit: adminLimit ?? 10,
        logQueries: env.LOG_QUERIES === 'true',
        logLevel: env.LOG_LEVEL || (production ? 'info' : 'debug'),
        shutdownTimeoutMs: shutdownTimeoutMs ?? 10000,
        mongoTimeoutMs: mongoTimeoutMs ?? 10000,
        maxConnections: maxConnections ?? 64,
        authTimeoutMs: authTimeoutMs ?? 5000,
        idleTimeoutMs: idleTimeoutMs ?? 60000,
        maxAuthFailures: maxAuthFailures ?? 5,
        timeoutMs: timeoutMs ?? 200,
        connectTimeoutMs,
        vnodes: vnodes ?? 150,
        healthIntervalMs: healthIntervalMs ?? 1000,
        healthTimeoutMs: healthTimeoutMs ?? Math.max(timeoutMs ?? 200, 500),
        healthFailThreshold: healthFailThreshold ?? 3,
        healthRecoverThreshold: healthRecoverThreshold ?? 2
    };
}

module.exports = {
    readConfig,
    readInt,
    normalizeOrigins,
    parseTrustProxy
};
