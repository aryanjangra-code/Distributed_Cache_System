'use strict';

const { performance } = require('node:perf_hooks');

function percentile(values, fraction) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function aggregate(entries, durationMs) {
    const latencies = entries.map((entry) => entry.latencyMs);
    const statusCodes = {};
    const cacheStatus = {};
    for (const entry of entries) {
        statusCodes[entry.status] = (statusCodes[entry.status] || 0) + 1;
        const cache = entry.cache || 'UNKNOWN';
        cacheStatus[cache] = (cacheStatus[cache] || 0) + 1;
    }
    return {
        requests: entries.length,
        throughput: durationMs > 0 ? Number((entries.length * 1000 / durationMs).toFixed(2)) : 0,
        meanMs: latencies.length ? Number((latencies.reduce((sum, value) => sum + value, 0) / latencies.length).toFixed(3)) : 0,
        p50Ms: Number(percentile(latencies, 0.50).toFixed(3)),
        p95Ms: Number(percentile(latencies, 0.95).toFixed(3)),
        p99Ms: Number(percentile(latencies, 0.99).toFixed(3)),
        statusCodes,
        cacheStatus
    };
}

async function runPhase({ baseUrl, queries, concurrency, iterations, durationMs, cold, warmup }) {
    for (let index = 0; index < warmup; index += 1) {
        const query = queries[index % queries.length];
        await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(query)}${cold ? '&bypass=1' : ''}`);
    }
    const entries = [];
    const deadline = Date.now() + durationMs;
    let remaining = iterations;
    let sequence = 0;
    const workers = Array.from({ length: concurrency }, async () => {
        while ((durationMs ? Date.now() < deadline : remaining-- > 0)) {
            const query = queries[sequence++ % queries.length];
            const start = performance.now();
            const response = await fetch(
                `${baseUrl}/api/search?q=${encodeURIComponent(query)}${cold ? '&bypass=1' : ''}`
            );
            await response.text();
            entries.push({
                latencyMs: performance.now() - start,
                status: response.status,
                cache: response.headers.get('x-cache')
            });
        }
    });
    const start = performance.now();
    await Promise.all(workers);
    return aggregate(entries, performance.now() - start);
}

async function main(env = process.env) {
    const baseUrl = (env.BENCHMARK_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
    const queries = (env.BENCHMARK_QUERIES || 'javascript,react,node.js,c++,algorithms')
        .split(',')
        .map((query) => query.trim())
        .filter(Boolean);
    const concurrency = Number(env.BENCHMARK_CONCURRENCY || 8);
    const warmup = Number(env.BENCHMARK_WARMUP || 10);
    const durationS = env.BENCHMARK_DURATION_S ? Number(env.BENCHMARK_DURATION_S) : 0;
    const iterations = env.BENCHMARK_DURATION_S ? 0 : Number(env.BENCHMARK_ITERATIONS || 100);
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('BENCHMARK_CONCURRENCY must be positive');
    if (!Number.isInteger(warmup) || warmup < 0) throw new Error('BENCHMARK_WARMUP must be non-negative');

    const cold = await runPhase({
        baseUrl,
        queries,
        concurrency,
        iterations,
        durationMs: durationS * 1000,
        cold: true,
        warmup
    });
    const warm = await runPhase({
        baseUrl,
        queries,
        concurrency,
        iterations,
        durationMs: durationS * 1000,
        cold: false,
        warmup: 0
    });

    let stats;
    try {
        const [statsResponse, healthResponse] = await Promise.all([
            fetch(`${baseUrl}/api/stats`),
            fetch(`${baseUrl}/api/health`)
        ]);
        stats = await statsResponse.json();
        await healthResponse.text();
    } catch {
        stats = null;
    }
    const statusCounts = [cold.statusCodes, warm.statusCodes];
    const invalid = statusCounts.some((codes) =>
        Object.entries(codes).some(([status, count]) =>
            status === '429' || Number(status) >= 500
        )
    );
    console.log(JSON.stringify({
        environment: {
            node: process.version,
            cacheMode: stats?.cacheMode || 'unknown',
            nodeCount: Array.isArray(stats?.cache?.perNode) ? stats.cache.perNode.length : 1,
            corpusSize: stats?.documents ?? 'unknown'
        },
        cold,
        warm
    }, null, 2));
    if (invalid) {
        console.error('INVALID RUN: rate limited or errors');
        process.exitCode = 1;
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { percentile, aggregate, runPhase, main };
