'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const {
    indexDocument,
    removeDocument,
    clearIndex,
    nextDocumentId,
    getIndexStats,
    getTermInfo,
    documentStore,
    getCorpusFingerprint
} = require('./engine');
const { search, normalizeQuery } = require('./search');
const LRUCache = require('./lru');
const AsyncCache = require('./cache');
const { createMongoDocumentStore } = require('./mongo-store');
const RemoteCache = require('./remote-cache');
const { readConfig } = require('./config');
const { secretsMatch } = require('./secret');
const { createLogger } = require('./logger');

const MAX_QUERY_LENGTH = 200;
const DEFAULT_PAGE = 1;
const MAX_PAGE = 100000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_CACHE_VALUE_BYTES = 64 * 1024;
const MAX_CACHED_RESULT_POINTERS = 500;
let cacheCorpusVersion = 1;

// ---------- Corpus loading ----------

function validateCorpus(corpus) {
    if (!Array.isArray(corpus)) {
        throw new Error('Corpus must be a JSON array of documents');
    }

    const seenIds = new Set();
    corpus.forEach((doc, idx) => {
        if (doc === null || typeof doc !== 'object') {
            throw new Error(`corpus[${idx}] is not an object`);
        }
        if (doc.id === undefined || doc.id === null) {
            throw new Error(`corpus[${idx}] is missing id`);
        }
        if (typeof doc.title !== 'string' || typeof doc.text !== 'string') {
            throw new Error(`corpus[${idx}] (id ${doc.id}) must have string "title" and "text"`);
        }
        if (seenIds.has(doc.id)) {
            throw new Error(`corpus[${idx}] has duplicate id ${doc.id}`);
        }
        seenIds.add(doc.id);
    });

    return corpus;
}

function loadCorpus(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    return validateCorpus(JSON.parse(raw));
}

async function loadStartupCorpus(filePath, documentRepository) {
    if (!documentRepository) return loadCorpus(filePath);
    return validateCorpus(await documentRepository.loadDocuments());
}

async function bumpCacheCorpusVersion(documentRepository) {
    cacheCorpusVersion += 1;
    if (documentRepository && typeof documentRepository.saveCacheCorpusVersion === 'function') {
        await documentRepository.saveCacheCorpusVersion(cacheCorpusVersion);
    }
}

// ---------- Helpers ----------

function parsePositiveInt(value, fallback, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(n, max);
}

function roundMs(ms) {
    return Number(ms.toFixed(3));
}

function hydratePointers(pointers) {
    const hydrated = [];
    for (const pointer of pointers) {
        const doc = documentStore.get(pointer.id);
        if (!doc) continue;
        hydrated.push({
            id: doc.id,
            title: doc.title,
            text: doc.text,
            score: pointer.score,
            matchedTerms: pointer.matchedTerms || []
        });
    }
    return hydrated;
}

// ---------- Express App Factory ----------

function buildApp(
    cache,
    {
        searchRateLimit = 60,
        apiRateLimit = 120,
        logger = null,
        documentRepository = null,
        cacheMode = cache.mode || 'local',
        config = null,
        adminToken = undefined,
        corsOrigins = undefined
    } = {}
) {
    const app = express();
    const runtimeConfig = config || readConfig(process.env);
    const effectiveAdminToken = adminToken === undefined ? runtimeConfig.adminToken : adminToken;
    const effectiveCorsOrigins = corsOrigins === undefined
        ? runtimeConfig.corsOrigins
        : (typeof corsOrigins === 'string'
            ? corsOrigins.split(',').map((origin) => origin.trim()).filter(Boolean)
            : corsOrigins);
    const effectiveLogger = logger || createLogger({
        level: runtimeConfig.logLevel,
        logQueries: runtimeConfig.logQueries,
        production: runtimeConfig.production
    });

    app.disable('x-powered-by');
    app.set('trust proxy', runtimeConfig.trustProxy || false);
    app.use((_req, res, next) => {
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('X-Frame-Options', 'DENY');
        res.set('Referrer-Policy', 'no-referrer');
        next();
    });

    app.use((req, res, next) => {
        const origin = req.get('origin');
        if (!origin) return next();
        if (effectiveCorsOrigins.includes(origin)) return next();
        if (!runtimeConfig.production && effectiveCorsOrigins.length === 0) return next();
        return res.status(403).json({ error: 'Origin not allowed' });
    });
    app.use(cors({
        origin: effectiveCorsOrigins.length ? effectiveCorsOrigins : true,
        methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'x-admin-token']
    }));
    app.use(express.json({ limit: '1mb' }));
    const isValidAdminToken = (req) =>
        typeof effectiveAdminToken === 'string' &&
        effectiveAdminToken.length > 0 &&
        secretsMatch(req.get('x-admin-token'), effectiveAdminToken);

    const adminLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: runtimeConfig.adminAuthRateLimit,
        standardHeaders: true,
        legacyHeaders: false,
        skipSuccessfulRequests: true,
        message: { error: 'Too many failed admin attempts. Please try again later.' }
    });

    const requireAdmin = (req, res, next) => {
        if (runtimeConfig.production && !effectiveAdminToken) {
            return res.status(403).json({ error: 'Admin access is disabled' });
        }
        if (!effectiveAdminToken) return next();
        if (isValidAdminToken(req)) return next();
        return res.status(401).json({ error: 'Unauthorized' });
    };
    let documentMutationTail = Promise.resolve();
    const withDocumentMutationLock = (operation) => {
        const result = documentMutationTail.then(operation, operation);
        documentMutationTail = result.catch(() => {});
        return result;
    };

    const startedAt = Date.now();

    const searchLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: runtimeConfig.searchRateLimit,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many requests. Please try again later.' }
    });

    const apiLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: runtimeConfig.apiRateLimit,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many requests. Please try again later.' }
    });

    // Search endpoint: caches full ranked ID+score pointers keyed by sorted tokens.
    app.get('/api/search', searchLimiter, async (req, res) => {
        const started = performance.now();
        const page = parsePositiveInt(req.query.page, DEFAULT_PAGE, MAX_PAGE);
        const limit = parsePositiveInt(req.query.limit, DEFAULT_LIMIT, MAX_LIMIT);
        const rawQuery = req.query.q;
        const bypass = req.query.bypass === '1' || req.query.bypass === 'true';

        const emptyResponse = (cacheStatus = 'MISS', cacheKey = '') =>
            res.json({
                totalResults: 0,
                page,
                totalPages: 0,
                limit,
                capped: false,
                pointerCap: MAX_CACHED_RESULT_POINTERS,
                results: [],
                meta: {
                    cache: cacheStatus,
                    cacheKey,
                    routeNode: null,
                    tokens: [],
                    latencyMs: roundMs(performance.now() - started),
                    bypassed: bypass
                }
            });

        if (rawQuery === undefined || rawQuery === '') {
            return emptyResponse();
        }
        if (typeof rawQuery !== 'string') {
            return res.status(400).json({ error: "Query parameter 'q' must be a single string." });
        }
        if (rawQuery.length > MAX_QUERY_LENGTH) {
            return res
                .status(400)
                .json({ error: `Query is too long (max ${MAX_QUERY_LENGTH} characters).` });
        }

        const tokens = normalizeQuery(rawQuery);
        if (tokens.length === 0) {
            return emptyResponse();
        }

        const cacheKey = `search:v${cacheCorpusVersion}:${getCorpusFingerprint()}:${tokens.join(' ')}`;
        const owner = typeof cache.ownerOf === 'function' ? cache.ownerOf(cacheKey) : null;
        let ranked;
        let totalResults;
        let status;
        const compactRanked = (rankedResults) => ({
            totalResults: rankedResults.length,
            pointers: rankedResults.slice(0, MAX_CACHED_RESULT_POINTERS)
        });

        if (bypass) {
            const allRanked = search(rawQuery);
            const compact = compactRanked(allRanked);
            ranked = compact.pointers;
            totalResults = compact.totalResults;
            await cache.set(cacheKey, compact);
            status = 'bypass';
        } else {
            const result = await cache.getOrCompute(cacheKey, () =>
                compactRanked(search(rawQuery))
            );
            const cached = result.value;
            if (cached && Array.isArray(cached.pointers)) {
                ranked = cached.pointers;
                totalResults = cached.totalResults;
            } else {
                ranked = cached;
                totalResults = cached.length;
            }
            status = result.status;
        }

        const startIndex = (page - 1) * limit;
        const pagePointers = ranked.slice(startIndex, startIndex + limit);
        const results = hydratePointers(pagePointers);
        const capped = totalResults > MAX_CACHED_RESULT_POINTERS;
        const paginatedResults = Math.min(totalResults, MAX_CACHED_RESULT_POINTERS);
        const totalPages = Math.ceil(paginatedResults / limit);
        const latencyMs = roundMs(performance.now() - started);
        effectiveLogger.log(
            `Cache ${status.toUpperCase()} route=${owner?.id || 'local'}`
        );
        if (typeof effectiveLogger.logQuery === 'function') {
            effectiveLogger.logQuery(cacheKey);
        } else {
            effectiveLogger.log(`Cache ${status.toUpperCase()} route=${owner?.id || 'local'}: ${cacheKey}`);
        }

        res.set('X-Cache', status.toUpperCase());
        return res.json({
            totalResults,
            page,
            totalPages,
            limit,
            capped,
            pointerCap: MAX_CACHED_RESULT_POINTERS,
            results,
            meta: {
                cache: status.toUpperCase(),
                cacheKey,
                routeNode: owner?.id ?? null,
                tokens,
                latencyMs,
                bypassed: bypass
            }
        });
    });

    app.get('/healthz', (_req, res) => {
        res.status(200).json({ ok: true });
    });

    // Health check
    app.get('/api/health', apiLimiter, async (_req, res) => {
        const healthSnapshot = typeof cache.healthSnapshot === 'function'
            ? await cache.healthSnapshot()
            : null;
        const cacheStats = cacheMode === 'cluster'
            ? {}
            : await cache.stats();
        res.json({
            ok: true,
            uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
            documents: documentStore.size,
            storage: documentRepository ? 'mongodb' : 'local',
            cacheMode,
            cache: {
                size: cacheStats.size ?? 0,
                capacity: cacheStats.capacity ?? 0,
                mode: cacheMode,
                nodes: Array.isArray(healthSnapshot) ? healthSnapshot : undefined
            }
        });
    });

    // Overall engine + cache metrics
    app.get('/api/stats', apiLimiter, async (_req, res) => {
        res.json({
            uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
            documents: documentStore.size,
            storage: documentRepository ? 'mongodb' : 'local',
            cacheMode,
            index: getIndexStats(),
            cache: await cache.stats()
        });
    });

    // Cache inspector & controls
    app.get('/api/cache', apiLimiter, async (req, res) => {
        const [stats, entries] = await Promise.all([cache.stats(), cache.entries()]);
        const canViewValues = req.query.values === '1' && isValidAdminToken(req);
        const safeEntries = canViewValues
            ? entries
            : entries.map((entry) => {
                const { value, ...safe } = entry;
                return safe;
            });
        res.json({ stats, entries: safeEntries });
    });

    app.post('/api/cache', apiLimiter, adminLimiter, requireAdmin, async (req, res) => {
        const { key, value, ttlMs } = req.body ?? {};
        if (typeof key !== 'string' || !key.trim()) {
            return res.status(400).json({ error: 'key must be a non-empty string' });
        }
        if (value === undefined) {
            return res.status(400).json({ error: 'value is required' });
        }

        let serialized;
        try {
            serialized = JSON.stringify(value);
        } catch {
            return res.status(400).json({ error: 'value must be JSON-serializable' });
        }
        if (serialized === undefined) {
            return res.status(400).json({ error: 'value must be JSON-serializable' });
        }

        const sizeBytes = Buffer.byteLength(serialized, 'utf8');
        if (sizeBytes > MAX_CACHE_VALUE_BYTES) {
            return res
                .status(413)
                .json({ error: `Entry exceeds 64 KB limit (${sizeBytes} bytes)` });
        }

        let parsedTtl;
        if (ttlMs !== undefined) {
            if (ttlMs !== null && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0)) {
                return res.status(400).json({ error: 'ttlMs must be null or a positive number' });
            }
            parsedTtl = ttlMs;
        }

        const cleanKey = key.trim();
        const result = await cache.set(cleanKey, value, parsedTtl);
        if (result && result.stored === false) {
            return res
                .status(413)
                .json({ error: `Entry exceeds cache maxBytes (${sizeBytes} bytes)` });
        }
        const { evicted, expiredKeys } = result;
        return res.status(201).json({
            ok: true,
            key: cleanKey,
            sizeBytes,
            evicted,
            expiredKeys,
            stats: await cache.stats()
        });
    });

    app.patch('/api/cache', apiLimiter, adminLimiter, requireAdmin, async (req, res) => {
        const { capacity, defaultTtlMs, purgeExpired, resetStats } = req.body ?? {};
        let resized = { evicted: [], expiredKeys: [] };

        if (capacity !== undefined) {
            if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000) {
                return res
                    .status(400)
                    .json({ error: 'capacity must be an integer between 1 and 100000' });
            }
            resized = await cache.resize(capacity);
            if (resized.error) {
                return res.status(502).json({
                    error: 'All cache nodes failed',
                    failedNodes: resized.failedNodes || []
                });
            }
        }

        if (defaultTtlMs !== undefined) {
            if (
                defaultTtlMs !== null &&
                (typeof defaultTtlMs !== 'number' || !Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0)
            ) {
                return res
                    .status(400)
                    .json({ error: 'defaultTtlMs must be null or a positive number' });
            }
            await cache.setDefaultTtl(defaultTtlMs);
        }

        if (resetStats === true) {
            await cache.resetStats();
        }

        const purged = purgeExpired === true ? await cache.purgeExpired() : 0;

        return res.json({
            ok: true,
            purged,
            evicted: resized.evicted,
            expiredKeys: resized.expiredKeys,
            perNode: resized.perNode || null,
            failedNodes: resized.failedNodes || [],
            stats: await cache.stats()
        });
    });

    app.delete('/api/cache', apiLimiter, adminLimiter, requireAdmin, async (req, res) => {
        const key = req.query.key;
        if (typeof key === 'string' && key.length > 0) {
            const deleted = await cache.delete(key);
            return res.json({ ok: true, deleted, key, stats: await cache.stats() });
        }
        const flushed = await cache.clear();
        return res.json({ ok: true, flushed, stats: await cache.stats() });
    });

    // Document corpus & inverted index management (write-through cache invalidation)
    app.get('/api/documents', apiLimiter, (req, res) => {
        const term = typeof req.query.term === 'string' ? req.query.term.trim() : '';
        const page = parsePositiveInt(req.query.page, 1, 100000);
        const limit = parsePositiveInt(req.query.limit, 25, 100);
        const allDocuments = Array.from(documentStore.values()).sort((a, b) =>
            a.id < b.id ? 1 : a.id > b.id ? -1 : 0
        );
        const filtered = term
            ? allDocuments.filter((document) =>
                `${document.title} ${document.text}`.toLowerCase().includes(term.toLowerCase())
            )
            : allDocuments;
        const startIndex = (page - 1) * limit;
        const documents = filtered.slice(startIndex, startIndex + limit);
        return res.json({
            stats: getIndexStats(),
            documents,
            total: filtered.length,
            page,
            totalPages: Math.ceil(filtered.length / limit),
            termDetail: term ? getTermInfo(term) : null
        });
    });

    app.post('/api/documents', apiLimiter, adminLimiter, requireAdmin, async (req, res) => {
        const { title, text } = req.body ?? {};
        const cleanTitle = typeof title === 'string' ? title.trim() : '';
        const cleanText = typeof text === 'string' ? text.trim() : '';

        if (cleanTitle.length < 1 || cleanTitle.length > 200) {
            return res.status(400).json({ error: 'title must be 1-200 characters' });
        }
        if (cleanText.length < 1 || cleanText.length > 5000) {
            return res.status(400).json({ error: 'text must be 1-5000 characters' });
        }

        try {
            return await withDocumentMutationLock(async () => {
                let id = nextDocumentId();
                if (documentRepository) {
                    if (typeof documentRepository.allocateDocumentId === 'function') {
                        id = await documentRepository.allocateDocumentId();
                    } else {
                        const existing = Array.from(documentStore.keys());
                        id = existing.reduce((max, candidate) =>
                            typeof candidate === 'number' && Number.isInteger(candidate)
                                ? Math.max(max, candidate)
                                : max,
                        0) + 1;
                    }
                }
                const doc = { id, title: cleanTitle, text: cleanText };
                if (documentRepository) {
                    try {
                        await documentRepository.insert(doc);
                    } catch (error) {
                        if (error?.code === 11000) {
                            return res.status(409).json({ error: 'Duplicate document ID' });
                        }
                        throw error;
                    }
                }
                indexDocument(doc);
                cacheCorpusVersion += 1;
                if (documentRepository) {
                    try {
                        if (typeof documentRepository.bumpCacheCorpusVersion === 'function') {
                            cacheCorpusVersion = await documentRepository.bumpCacheCorpusVersion();
                        } else if (typeof documentRepository.saveCacheCorpusVersion === 'function') {
                            await documentRepository.saveCacheCorpusVersion(cacheCorpusVersion);
                        }
                    } catch (error) {
                        effectiveLogger.warn('Could not persist cache corpus version');
                    }
                }
                let invalidatedEntries = 0;
                try {
                    invalidatedEntries = await cache.clear();
                } catch (error) {
                    effectiveLogger.warn('Could not clear cache after document mutation');
                }
                return res.status(201).json({
                    document: doc,
                    stats: getIndexStats(),
                    invalidatedEntries
                });
            });
        } catch (error) {
            effectiveLogger.error('Document insert failed');
            return res.status(500).json({ error: 'Document write failed' });
        }
    });

    app.delete('/api/documents/:id', apiLimiter, adminLimiter, requireAdmin, async (req, res) => {
        const rawId = req.params.id;
        const parsedId = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
        const targetId = documentStore.has(parsedId) ? parsedId : rawId;

        return withDocumentMutationLock(async () => {
            if (!documentStore.has(targetId)) {
                return res.status(404).json({ error: `Document ${rawId} not found` });
            }
            try {
                if (documentRepository && !(await documentRepository.delete(targetId))) {
                    return res.status(404).json({ error: `Document ${rawId} not found` });
                }
            } catch (error) {
                effectiveLogger.error('Document delete failed');
                return res.status(500).json({ error: 'Document write failed' });
            }
            removeDocument(targetId);
            cacheCorpusVersion += 1;
            if (documentRepository) {
                try {
                    if (typeof documentRepository.bumpCacheCorpusVersion === 'function') {
                        cacheCorpusVersion = await documentRepository.bumpCacheCorpusVersion();
                    } else if (typeof documentRepository.saveCacheCorpusVersion === 'function') {
                        await documentRepository.saveCacheCorpusVersion(cacheCorpusVersion);
                    }
                } catch (error) {
                    effectiveLogger.warn('Could not persist cache corpus version');
                }
            }
            let invalidatedEntries = 0;
            try {
                invalidatedEntries = await cache.clear();
            } catch (error) {
                effectiveLogger.warn('Could not clear cache after document mutation');
            }
            return res.json({
                ok: true,
                removedId: targetId,
                stats: getIndexStats(),
                invalidatedEntries
            });
        });
    });

    // API 404 fallback
    app.use('/api', (_req, res) => {
        res.status(404).json({ error: 'API endpoint not found' });
    });

    // Handle invalid JSON bodies from express.json() cleanly + generic 500 handler
    app.use((err, _req, res, next) => {
        if (err && err.type === 'entity.parse.failed') {
            return res.status(400).json({ error: 'Invalid JSON request body' });
        }
        effectiveLogger.error('Unhandled request error');
        if (res.headersSent) return next(err);
        return res.status(500).json({ error: 'Internal server error' });
    });

    return app;
}

// ---------- Startup ----------

function readIntEnv(name, fallback, { min, max }, env = process.env) {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
    }
    return n;
}

function createCacheFromEnv(env = process.env, logger = console) {
    const runtimeConfig = readConfig(env);
    const mode = runtimeConfig.cacheMode;
    const ttlMs = runtimeConfig.cacheTtlMs;
    if (mode === 'local') {
        const capacity = runtimeConfig.cacheCapacity;
        const maxBytes = runtimeConfig.cacheMaxBytes;
        const cache = new AsyncCache(new LRUCache(capacity, { ttlMs, maxBytes }));
        cache.mode = mode;
        return cache;
    }

    if (!runtimeConfig.nodes.trim()) {
        throw new Error('NODES is required when CACHE_MODE=cluster');
    }
    const cache = new RemoteCache({
        nodes: runtimeConfig.nodes,
        secret: runtimeConfig.nodeSecret,
        timeoutMs: runtimeConfig.timeoutMs,
        connectTimeoutMs: runtimeConfig.connectTimeoutMs,
        vnodes: runtimeConfig.vnodes,
        healthCheckIntervalMs: runtimeConfig.healthIntervalMs,
        healthTimeoutMs: runtimeConfig.healthTimeoutMs,
        healthFailThreshold: runtimeConfig.healthFailThreshold,
        healthRecoverThreshold: runtimeConfig.healthRecoverThreshold,
        defaultTtlMs: ttlMs,
        logger
    });
    cache.mode = mode;
    return cache;
}

async function start() {
    let port;
    let cache;
    let corpusPath;
    let corpus;
    let documentRepository;
    let runtimeConfig;
    let startupLogger;

    try {
        runtimeConfig = readConfig(process.env);
        startupLogger = createLogger({
            level: runtimeConfig.logLevel,
            logQueries: runtimeConfig.logQueries,
            production: runtimeConfig.production
        });
        port = runtimeConfig.port;
        corpusPath = runtimeConfig.corpusPath;
        for (const warning of runtimeConfig.warnings) {
            startupLogger.warn(warning);
        }

        if (runtimeConfig.mongodbUri) {
            documentRepository = await createMongoDocumentStore({
                uri: runtimeConfig.mongodbUri,
                dbName: runtimeConfig.mongodbDb,
                serverSelectionTimeoutMS: runtimeConfig.mongoTimeoutMs,
                connectTimeoutMS: runtimeConfig.mongoTimeoutMs
            });
            if (typeof documentRepository.loadCacheCorpusVersion === 'function') {
                cacheCorpusVersion = await documentRepository.loadCacheCorpusVersion();
            }
            if (typeof documentRepository.initializeIdCounter === 'function') {
                await documentRepository.initializeIdCounter();
            }
        }

        corpus = await loadStartupCorpus(corpusPath, documentRepository);
        clearIndex();
        corpus.forEach((doc) => indexDocument(doc));
        cache = createCacheFromEnv(process.env);
    } catch (error) {
        if (documentRepository) await documentRepository.close();
        throw new Error(`Startup failed: ${error.message}`, { cause: error });
    }

    startupLogger.log(`Database size: ${documentStore.size}`);
    startupLogger.log(
        `Successfully indexed ${corpus.length} documents from ` +
        `${documentRepository ? 'MongoDB Atlas' : corpusPath}.`
    );

    const app = buildApp(cache, {
        documentRepository,
        cacheMode: cache.mode,
        config: runtimeConfig
    });
    const server = app.listen(port, () =>
        startupLogger.log(`Search API Gateway running on port ${port}`)
    );

    let cleanupPromise;
    const cleanup = () => {
        if (!cleanupPromise) {
            cleanupPromise = (async () => {
                if (typeof cache.close === 'function') await cache.close();
                if (documentRepository) await documentRepository.close();
            })();
        }
        return cleanupPromise;
    };

    let shuttingDown = false;
    let forcedShutdown = false;
    const shutdown = (signal) => {
        if (shuttingDown) {
            forcedShutdown = true;
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            process.exit(1);
        }
        shuttingDown = true;
        startupLogger.log(`Gateway shutting down (${signal})`);
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
        const timeout = setTimeout(() => {
            forcedShutdown = true;
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        }, runtimeConfig.shutdownTimeoutMs);
        timeout.unref();
        server.close((error) => {
            clearTimeout(timeout);
            if (error) {
                forcedShutdown = true;
            }
            cleanup().finally(() => {
                process.exitCode = forcedShutdown ? 1 : 0;
            });
        });
    };

    server.on('error', (error) => {
        startupLogger.error(`Could not listen on port ${port}`);
        process.exitCode = 1;
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        cleanup().catch((closeError) =>
            startupLogger.error('Could not close gateway resources')
        );
    });
    server.on('close', () => {
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        cleanup().catch((error) =>
            startupLogger.error('Could not close gateway resources')
        );
    });
    const onSigint = () => shutdown('SIGINT');
    const onSigterm = () => shutdown('SIGTERM');
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    return server;
}

if (require.main === module) {
    start().catch((error) => {
        const startupLogger = createLogger({ production: process.env.NODE_ENV === 'production' });
        startupLogger.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    buildApp,
    createCacheFromEnv,
    loadCorpus,
    loadStartupCorpus,
    start
};
