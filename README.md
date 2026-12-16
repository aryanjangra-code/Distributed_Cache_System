# Distributed Cache System

A Node.js/Express full-text search gateway with a consistent-hash ring, authenticated NDJSON-over-TCP cache nodes, optional MongoDB Atlas persistence, and a React/Vite dashboard.

## Features

- Unicode-aware full-text indexing and smoothed TF-IDF ranking.
- Shared-nothing cache nodes backed by an O(1) hash-map/doubly-linked-list LRU.
- Consistent-hash routing, single-flight miss coalescing, TTL, byte limits, health failover and recovery.
- Compact search cache payloads: top 500 pointer records plus the true result count.
- Corpus fingerprint and cache corpus version in every search key.
- MongoDB write-through document mutations and atomic ID allocation.
- Public read-only dashboard with admin-token-gated writes.
- Docker Compose and a single-host production launcher.

## Gateway Environment Variables

| Variable | Default | Production requirement | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | recommended `production` | Enables strict startup validation. |
| `PORT` | `3000` | required for container hosts | Gateway HTTP port. |
| `CACHE_MODE` | `local` | `local` or `cluster` | Cache implementation mode. |
| `CACHE_CAPACITY` | `50` | optional | Entry count limit. |
| `CACHE_MAX_BYTES` | `16777216` | optional | Value-byte limit only; runtime/V8 overhead is excluded. |
| `CACHE_TTL_MS` | unset | optional | Default cache entry TTL. |
| `NODES` | empty | required in cluster mode | `id@host:port` comma-separated list. |
| `NODE_SECRET` | empty | required, 24+ chars, in cluster/production | Shared cache-node authentication secret. |
| `ADMIN_TOKEN` | unset | optional; unset means writes 403 in production | Dashboard/admin mutation credential. |
| `CORS_ORIGINS` | empty | required in production | Comma-separated normalized browser origins. |
| `TRUST_PROXY` | unset/false | optional | Express hop count, `loopback`, or comma-separated subnets. |
| `MONGODB_URI` | empty | optional; Atlas recommended | MongoDB/Atlas connection URI. |
| `MONGODB_DB` | `distributed_cache` | optional | MongoDB database name. |
| `MONGODB_TIMEOUT_MS` | `10000` | optional | MongoDB connect/server-selection timeout. |
| `CORPUS_PATH` | `./corpus.json` | optional | Local corpus path when MongoDB is unset. |
| `SEARCH_RATE_LIMIT` | `60` | optional | Search requests/minute/IP. |
| `API_RATE_LIMIT` | `120` | optional | API requests/minute/IP. |
| `ADMIN_AUTH_RATE_LIMIT` | `10` | optional | Failed admin attempts/minute/IP. |
| `LOG_QUERIES` | `false` | optional | Log search queries instead of only cache-key hashes. |
| `LOG_LEVEL` | `debug` dev / `info` prod | optional | Logger level. |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | optional | Forced gateway shutdown timeout. |
| `CACHE_NODE_TIMEOUT_MS` | `200` | optional | Node command timeout. |
| `CACHE_CONNECT_TIMEOUT_MS` | request timeout | optional | Node TCP connect timeout. |
| `CACHE_HEALTH_INTERVAL_MS` | `1000` | optional | Health polling interval. |
| `CACHE_HEALTH_TIMEOUT_MS` | max(request timeout, 500) | optional | Health ping timeout. |
| `CACHE_HEALTH_FAIL_THRESHOLD` | `3` | optional | Consecutive failures before removal. |
| `CACHE_HEALTH_RECOVER_THRESHOLD` | `2` | optional | Consecutive successes before recovery. |
| `CACHE_VNODES` | `150` | optional | Virtual ring points per node. |

## Cache Node Environment Variables

| Variable | Default | Production requirement | Purpose |
| --- | --- | --- | --- |
| `NODE_ID` | `node-1` | unique | Node identity. |
| `NODE_HOST` | `127.0.0.1` | container `0.0.0.0` | TCP bind address. |
| `NODE_PORT` | `7001` | unique | TCP port. |
| `NODE_SECRET` | empty | required, 24+ chars | AUTH secret. |
| `CACHE_CAPACITY` | `50` | optional | Entry count limit. |
| `CACHE_MAX_BYTES` | `16777216` | optional | Value-byte limit only. |
| `CACHE_TTL_MS` | unset | optional | Default entry TTL. |
| `SWEEP_INTERVAL_MS` | `10000` | optional | Expired-entry sweep interval. |
| `MAX_CONNECTIONS` | `64` | optional | Maximum concurrent TCP connections. |
| `AUTH_TIMEOUT_MS` | `5000` | optional | AUTH deadline. |
| `IDLE_TIMEOUT_MS` | `60000` | optional | Idle socket timeout. |
| `MAX_AUTH_FAILURES` | `5` | optional | Failed AUTH attempts allowed per connection. |

## Security Model

- Search, health, stats and document reads are public.
- Cache/document mutation endpoints require `x-admin-token` when `ADMIN_TOKEN` is configured.
- In production with no `ADMIN_TOKEN`, all write endpoints return 403.
- The dashboard never persists the admin token in storage, cookies or URLs.
- Cache entries hide values from public `/api/cache`; `?values=1` requires a valid admin token.
- MongoDB URIs and secrets are never included in API responses or startup success logs.
- Node TCP ports are private control-plane ports and must not be internet-exposed.
- `TRUST_PROXY` must match a real reverse proxy; otherwise all visitors can share a rate-limit bucket.

## Running Locally

```bash
npm install
npm --prefix frontend install
npm start
npm test
npm --prefix frontend run build
```

For the three-node demo:

```bash
npm run demo
```

Override demo ports with `DEMO_NODE_PORT_BASE`, `DEMO_API_PORT`, `DEMO_FRONTEND_PORT`, and `DEMO_NODE_SECRET`.

## Running with Docker Compose

Create a secret file or export placeholders, then:

```bash
export NODE_SECRET='replace-with-a-strong-24-character-secret'
export ADMIN_TOKEN='replace-with-a-strong-admin-secret'
export CORS_ORIGINS='http://localhost:5173'
docker compose up --build
```

Copy `.env.example` to `.env` for a local environment file. `.env` is gitignored.

Test sequence:

```bash
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS 'http://127.0.0.1:3000/api/search?q=javascript'
curl -fsS 'http://127.0.0.1:3000/api/search?q=javascript'
docker compose stop cache-a
curl -fsS 'http://127.0.0.1:3000/api/search?q=javascript'
docker compose start cache-a
```

The first search should be `MISS`, the repeat `HIT`, node-a loss should leave the gateway available, and restart should restore node-a after recovery thresholds.

## Atlas Seeding

The gateway does not read `corpus.json` when `MONGODB_URI` is set. Seed Atlas explicitly:

```bash
MONGODB_URI='mongodb+srv://...' MONGODB_DB=distributed_cache \
npm run seed:atlas -- --dry-run

MONGODB_URI='mongodb+srv://...' MONGODB_DB=distributed_cache \
npm run seed:atlas -- --replace --confirm
```

Use `SEED_INPUT=corpus.json` to select another JSON array file.

## Benchmarking

Start the target gateway with enough search/API rate-limit capacity, then:

```bash
BENCHMARK_URL=http://127.0.0.1:3000 \
BENCHMARK_QUERIES='javascript,react,node.js,c++,algorithms' \
BENCHMARK_CONCURRENCY=8 \
BENCHMARK_ITERATIONS=100 \
BENCHMARK_WARMUP=10 \
npm run benchmark
```

The benchmark reports separate COLD and WARM phases. COLD requests force recomputation; WARM requests use the normal cache path. If a run returns 429 or 5xx responses it exits non-zero and is not a valid benchmark. Report Node version, cache mode, node count, corpus size and the host/container type honestly.

Docker Compose is a host-agnostic deployment and the `start:prod` free/single-host mode simulates a cluster with three separate loopback processes. It is not evidence of cross-host replication or global availability.

## Deployment

The frontend can be hosted on Vercel. Set `VITE_API_URL` to the gateway origin. Docker Compose or `npm run start:prod` can host the gateway and cache nodes on a suitable host. A production deployment must configure strong secrets, a MongoDB Atlas URI, CORS origins, TLS and private cache-node networking.
