# Distributed Cache System - Project Report

## 1. Project Summary

The Distributed Cache System is a Node.js and Express search platform that combines an in-memory full-text search engine with a distributed, shared-nothing cache. It uses:

- A doubly linked list and hash map based LRU cache.
- A gateway that normalizes search queries and routes cache operations through a consistent hash ring.
- Raw TCP cache nodes using an authenticated NDJSON protocol.
- Optional MongoDB Atlas persistence for the document corpus.
- A React and Vite dashboard for search, routing, cache, node, and document operations.

The project is designed for local development, a three-node cluster demo, Docker deployment, and optional managed MongoDB persistence.

## 2. Repository Structure

| Path | Responsibility |
| --- | --- |
| `server.js` | Express gateway, search API, corpus management, cache configuration, and startup/shutdown. |
| `engine.js` | Inverted index and document store. |
| `search.js` | Query normalization, TF-IDF scoring, title boost, and ranked pointer generation. |
| `processor.js` | Tokenization and stop-word processing. |
| `lru.js` | Doubly linked list/hash map LRU implementation, TTL, byte limits, and statistics. |
| `cache.js` | Async cache facade and single-flight cache miss coalescing. |
| `hash-ring.js` | Consistent-hash ring and virtual-node placement. |
| `remote-cache.js` | Gateway-to-node routing, health checks, fallback, and node recovery. |
| `tcp-cache-client.js` | Multiplexed TCP client used by the gateway. |
| `cache-node.js` | Shared-nothing TCP cache node and command implementation. |
| `mongo-store.js` | MongoDB loading, document mutations, and cache corpus version persistence. |
| `PROTOCOL.md` | Finalized TCP wire protocol specification. |
| `frontend/` | React dashboard and Vite build. |
| `test/` | Node test suite for cache data structures, HTTP APIs, cluster behavior, and TCP protocol. |
| `scripts/seed-corpus.js` | Generates 20k–25k-style synthetic corpus files. |
| `scripts/benchmark.js` | Runs repeated HTTP search requests and reports latency percentiles. |
| `docker-compose.yml` | Three-node cache cluster and gateway deployment. |

## 3. Implemented Features

### Search and Cache

- Text tokenization, stop-word removal, de-duplicated normalized query tokens, and word-order-independent cache keys.
- Inverted index and smoothed TF-IDF ranking with title boosting.
- LRU entry count and byte-size limits.
- TTL expiration, lazy eviction, and background sweeping.
- Single-flight request coalescing for concurrent misses.
- Pagination after ranked result caching.
- Cache status headers and routing metadata.
- `X-Cache` values for MISS, HIT, COALESCED, and BYPASS behavior.

### Distributed Cache

- Consistent-hash virtual-node ring.
- Shared-nothing TCP cache nodes.
- Persistent, multiplexed TCP connections.
- Authentication with a shared node secret.
- Request and response line limits.
- Node health detection and automatic ring removal/recovery.
- Gateway origin fallback when nodes are unavailable.
- Graceful cache-node and gateway shutdown.

### Search Payload Optimization

The gateway caches a compact object containing:

- `totalResults`: the complete number of ranked matches.
- `pointers`: at most 500 lightweight result pointers.

Pointer payloads contain document ID, score, and matched terms. Full document title and text are hydrated from the gateway in-memory document store only for the requested page.

### Cache Corpus Versioning

Search keys use the form:

```text
search:v<N>:<sorted normalized tokens>
```

The corpus version starts at 1 and increments after document add or delete operations. MongoDB persists the version in the `metadata` collection under `cache-corpus-version`. When MongoDB is used, this ensures a restarted gateway resumes the same key-generation version. Document mutations still clear the cache; versioned keys prevent stale entries from being reused when corpus data changes.

### MongoDB Persistence

- MongoDB startup loads only the `documents` collection.
- An empty collection is accepted and does not fall back to the local JSON corpus.
- Insert and delete mutations write through MongoDB before updating the in-memory index.
- Persistence failures leave the in-memory index unchanged.
- MongoDB `_id` or explicit `id` values are mapped into document IDs.

### HTTP API

Primary endpoints include:

- `GET /api/search`
- `GET /api/health`
- `GET /api/stats`
- `GET /api/cache`
- `POST /api/cache`
- `PATCH /api/cache`
- `DELETE /api/cache`
- `GET /api/documents`
- `POST /api/documents`
- `DELETE /api/documents/:id`

### Security Controls

- Set `ADMIN_TOKEN` to require `x-admin-token` for all mutating cache and document endpoints.
- Set `CORS_ORIGINS` to a comma-separated allowlist of browser origins.
- Existing no-token/no-allowlist behavior remains available for local development.
- Cache node communication uses `NODE_SECRET` for socket authentication.

## 4. React Dashboard

The dashboard provides:

- Search execution and debounce behavior.
- Cache HIT/MISS/BYPASS and latency reporting.
- Consistent-ring routing trace.
- Live gateway and cache-node statistics.
- Cache entry inspection and manual cache operations.
- Document listing, creation, and deletion.
- Light and dark themes.

## 5. Configuration

### Gateway

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP gateway port. |
| `CACHE_MODE` | `local` | `local` or `cluster`. |
| `CACHE_CAPACITY` | `50` | Local LRU capacity. |
| `CACHE_MAX_BYTES` | `16 MB` | Local LRU byte limit. |
| `CACHE_TTL_MS` | no expiry | Default cache entry TTL. |
| `NODES` | required in cluster mode | Comma-separated node definitions. |
| `NODE_SECRET` | empty | Shared TCP node authentication secret. |
| `CACHE_NODE_TIMEOUT_MS` | `200` | Cache request timeout. |
| `CACHE_CONNECT_TIMEOUT_MS` | request timeout | TCP connection timeout. |
| `CACHE_HEALTH_INTERVAL_MS` | `1000` | Node health-check interval. |
| `CACHE_VNODES` | `150` | Virtual ring positions per node. |
| `ADMIN_TOKEN` | empty | Protects mutating endpoints. |
| `CORS_ORIGINS` | empty/unrestricted | Comma-separated CORS allowlist. |
| `MONGODB_URI` | empty | MongoDB connection URI. |
| `MONGODB_DB` | `distributed_cache` | MongoDB database name. |
| `CORPUS_PATH` | `corpus.json` | Local corpus path. |

### Cache Nodes

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ID` | `node-1` | Cache node identity. |
| `NODE_HOST` | `127.0.0.1` | TCP bind address. |
| `NODE_PORT` | `7001` | TCP listen port. |
| `NODE_SECRET` | empty | Authentication secret. |
| `CACHE_CAPACITY` | `50` | Entry capacity. |
| `CACHE_MAX_BYTES` | `16 MB` | Byte limit. |
| `CACHE_TTL_MS` | no expiry | Default entry TTL. |
| `SWEEP_INTERVAL_MS` | `10000` | Expiration sweep interval. |

## 6. Running the Project

Install dependencies:

```bash
npm install
npm --prefix frontend install
```

Run local gateway:

```bash
npm start
```

Run the complete local cluster demo:

```bash
npm run demo
```

The demo launcher automatically installs missing backend or frontend dependencies, verifies all required ports, starts three authenticated cache nodes, starts the gateway with cluster routing and a local CORS allowlist, waits for both HTTP services to become reachable, and shuts down all child processes on `Ctrl+C`.

Run tests:

```bash
npm test
```

Build the frontend:

```bash
npm --prefix frontend run build
```

## 7. Docker Deployment

Build and start the three-node Docker cluster:

```bash
NODE_SECRET=replace-me \
ADMIN_TOKEN=replace-me \
CORS_ORIGINS=http://localhost:5173 \
docker compose up --build
```

The Compose file starts:

- `node-a` on port `7001`
- `node-b` on port `7002`
- `node-c` on port `7003`
- the gateway on port `3000`

Each cache node is assigned a `128M` memory limit and a 64 MB configured cache byte limit by default.

## 8. Seed and Benchmark Commands

Generate the default 22,000-document corpus:

```bash
npm run seed
```

Generate a custom corpus:

```bash
SEED_DOCUMENT_COUNT=25000 SEED_OUTPUT=corpus-large.json npm run seed
```

Benchmark the gateway:

```bash
BENCHMARK_URL=http://127.0.0.1:3000 \
BENCHMARK_ITERATIONS=100 \
BENCHMARK_QUERY=javascript \
npm run benchmark
```

The benchmark output includes mean, p50, p95, and p99 latency.

## 9. Verification Record

### Baseline before mutation

- Backend: 27 tests passed, 0 failed.
- Frontend: production build succeeded.

The baseline covered cache-node protocol, TTL, byte limits, authentication, TCP framing, hash-ring behavior, node loss/recovery, gateway HTTP behavior, MongoDB startup behavior, and write-through invalidation.

### Verification after mutation

Post-change verification observed in this session:

- `npm test`: 28 tests passed, 0 failed.
- `npm --prefix frontend run build`: succeeded; 16 modules transformed and assets emitted.
- Seed smoke test: `SEED_DOCUMENT_COUNT=100` generated a valid JSON array of 100 documents.
- Demo launcher smoke test: `npm run demo` started three cache nodes, the cluster gateway, and Vite frontend; `/api/health`, `/api/search?q=javascript`, and the frontend root returned successful responses.
- Docker Compose configuration check: skipped because Docker is unavailable in the execution environment.
- Cluster routing, cache recovery, compact payload caching, and admin authentication are covered by passing Node tests.

## 10. Deployment Status

The repository includes Docker Compose configuration and an environment-based gateway configuration suitable for container deployment.

The following cloud operations were not completed because they require external accounts and credentials:

- Netlify frontend deployment.
- Atlas database provisioning and network allowlisting.
- Oracle infrastructure/container deployment.
- Domain, TLS, secrets manager, and production CORS setup.

Before production deployment:

1. Set a strong `NODE_SECRET`.
2. Set a strong `ADMIN_TOKEN`.
3. Restrict `CORS_ORIGINS` to the deployed frontend origin.
4. Use a secret manager or runtime environment; never commit `.env`.
5. Provision Atlas and set `MONGODB_URI` and `MONGODB_DB`.
6. Restrict TCP cache-node ports to the gateway network.
7. Configure TLS at the gateway or reverse-proxy edge.
8. Add container and application log monitoring.

## 11. Remaining Production Work

- Automated CI workflow for tests and frontend build.
- Production TLS and reverse proxy.
- Authentication and authorization beyond the administrative token.
- Production observability, metrics, tracing, and alerting.
- Automated Atlas seed/migration workflow.
- Automated benchmark regression thresholds.
- Cross-node cache replication if required by availability objectives.
- External hosting, DNS, and certificate provisioning.
