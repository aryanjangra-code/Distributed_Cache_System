'use strict';

const { performance } = require('node:perf_hooks');

const baseUrl = (process.env.BENCHMARK_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const iterations = Number(process.env.BENCHMARK_ITERATIONS || 100);
const query = process.env.BENCHMARK_QUERY || 'javascript';
if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError('BENCHMARK_ITERATIONS must be a positive integer');
}

async function main() {
    const latencies = [];
    let status = 0;
    for (let index = 0; index < iterations; index += 1) {
        const start = performance.now();
        const response = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent(query)}&bypass=${index === 0 ? '1' : '0'}`);
        status = response.status;
        await response.text();
        latencies.push(performance.now() - start);
    }
    latencies.sort((a, b) => a - b);
    const sum = latencies.reduce((total, value) => total + value, 0);
    const percentile = (fraction) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * fraction))];
    console.log(JSON.stringify({
        baseUrl,
        query,
        iterations,
        status,
        meanMs: Number((sum / latencies.length).toFixed(3)),
        p50Ms: Number(percentile(0.50).toFixed(3)),
        p95Ms: Number(percentile(0.95).toFixed(3)),
        p99Ms: Number(percentile(0.99).toFixed(3))
    }, null, 2));
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
