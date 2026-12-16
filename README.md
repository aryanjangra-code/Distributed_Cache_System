# Distributed Cache System

An in-memory cache and full-text search project built with Node.js and Express.

## What exists today

- A full-text search engine with text tokenization, stop-word removal, an inverted index, and smoothed TF-IDF scoring.
- A custom LRU cache implemented with a hash map and doubly linked list.
- Cache entry TTLs, hit/miss statistics, byte accounting, entry-count capacity, and byte-size capacity.
- Single-flight request coalescing for cache misses.
- A cache-aside `/api/search` endpoint. Query tokens are normalized and de-duplicated, and equivalent queries reuse cache entries.
- Local or cluster cache mode, with the gateway routing to shared-nothing TCP cache nodes through the consistent-hash ring.
- Gateway fallback to the search index when a routed cache node misses or is unreachable.
- Cache management and document endpoints for inspection, manual writes, resizing, flushing, adding documents, and deleting documents.
- Write-through invalidation: cache entries are cleared after corpus document changes.
- A React search and cluster console in `frontend/` with request routing traces, live node health, per-node cache stats, and query-owner reporting.
- Pagination, query validation, rate limiting, CORS, and cache status headers.
- Raw TCP wire protocol specification in `PROTOCOL.md`.
- Optional MongoDB Atlas persistence for the document corpus. The gateway loads documents into its in-memory search index at startup; cache nodes remain opaque key-value stores.

## Roadmap progress

### Complete: Steps 1–7

Connect timeouts, consistent-hash distribution/removal tests, `RemoteCache` operations and stats, cluster-mode configuration and shutdown, a three-node gateway integration test, manual routing smoke testing, and automatic node health removal/recovery are implemented.

### In progress: Step 11

The dashboard reports live node membership and health, per-node stats, and the owner of the last search. Its circular view visualizes membership only; exact virtual-node positions are not exposed by the gateway API yet.

### Implemented: Steps 8–10 and 12–13
Steps 8–10 and 12–13 are implemented in source; production cloud account deployment requires external credentials.

8. Search cache entries store only the top 500 pointer records plus `totalResults`.
9. Search cache keys use `search:vN:` and MongoDB persists the corpus cache version.
10. Docker Compose starts three bounded-memory cache nodes and the gateway.
12. `npm run seed` and `npm run benchmark` provide corpus generation and HTTP benchmarking.
13. Mutating HTTP endpoints accept `ADMIN_TOKEN`, CORS accepts an allowlist via `CORS_ORIGINS`, and deployment configuration is documented. Netlify/Atlas/Oracle resource deployment requires external credentials.

Optional cross-node replication is not implemented.

## Tech stack

- Backend: Node.js and Express
- Persistence: MongoDB Atlas (optional)
- Frontend: React and Vite
- Data structures: hash maps, sets, and doubly linked lists

## Running

Install dependencies once:

```bash
npm install
npm --prefix frontend install
```

- Local gateway only: `npm start`.
- Three-node cluster and frontend together: `npm run demo`.
- Test suite: `npm test`.

`npm start` starts the gateway in local cache mode by default. `npm run demo` starts three cache nodes, a cluster-mode gateway, and the Vite frontend together; open the frontend URL printed in the terminal and press `Ctrl+C` to stop all processes. The demo uses ports `7001`–`7003` for nodes, `3000` for the gateway, and `5173` for the frontend. If any are occupied, override them with `DEMO_NODE_PORT_BASE`, `DEMO_API_PORT`, or `DEMO_FRONTEND_PORT`.

The server reads `PORT`, `CACHE_MODE`, `CACHE_CAPACITY`, `CACHE_TTL_MS`, `CACHE_MAX_BYTES`, and `CORPUS_PATH` environment variables. Cluster mode additionally reads `NODES`, `NODE_SECRET`, `CACHE_NODE_TIMEOUT_MS`, `CACHE_CONNECT_TIMEOUT_MS`, `CACHE_HEALTH_INTERVAL_MS`, and `CACHE_VNODES`. MongoDB settings are `MONGODB_URI` and `MONGODB_DB`.

### Distributed cache mode

The gateway defaults to local cache mode. To route cache operations to independent TCP cache nodes, configure:

```env
CACHE_MODE=cluster
NODES=node-a@cache-a.example.com:7001,node-b@cache-b.example.com:7001,node-c@cache-c.example.com:7001
NODE_SECRET=shared-node-secret
CACHE_NODE_TIMEOUT_MS=500
CACHE_CONNECT_TIMEOUT_MS=500
CACHE_HEALTH_INTERVAL_MS=1000
CACHE_VNODES=150
CACHE_TTL_MS=300000
```

Set the same `NODE_SECRET` on each cache node. `NODES` is a comma-separated list of `id@host:port` entries reachable from the gateway. `CACHE_NODE_TIMEOUT_MS` bounds node requests; `CACHE_CONNECT_TIMEOUT_MS` bounds establishing a connection and defaults to the request timeout. Increase them if the gateway and cache nodes communicate over higher-latency networks. `CACHE_HEALTH_INTERVAL_MS` controls how often the gateway pings every configured node. `CACHE_VNODES` controls virtual ring points per node. The gateway closes its TCP connections when its HTTP server shuts down.

The health loop removes nodes that fail PING from the active hash ring and restores them after a successful PING. During detection, an unavailable owner can still cause a cache miss; the gateway recomputes from its in-memory index. After the node is removed, affected keys route to their next live owner. If all nodes are offline, searches still recompute at the gateway without cache storage.

#### Manual three-node smoke test

For a one-command local setup, use `npm run demo`. To start components in separate terminals instead:

Open three terminals and start one node in each:

```bash
NODE_ID=node-a NODE_PORT=7001 NODE_SECRET=dev-secret npm run start:node
NODE_ID=node-b NODE_PORT=7002 NODE_SECRET=dev-secret npm run start:node
NODE_ID=node-c NODE_PORT=7003 NODE_SECRET=dev-secret npm run start:node
```

In a fourth terminal, start the gateway with the same shared secret:

```bash
CACHE_MODE=cluster \
NODES=node-a@127.0.0.1:7001,node-b@127.0.0.1:7002,node-c@127.0.0.1:7003 \
NODE_SECRET=dev-secret \
CACHE_NODE_TIMEOUT_MS=500 \
CACHE_VNODES=150 \
npm start
```

Run a query twice, then try other query terms:

```bash
curl -s 'http://localhost:3000/api/search?q=javascript'
curl -s 'http://localhost:3000/api/search?q=javascript'
curl -s 'http://localhost:3000/api/search?q=react'
```

The first request should report `meta.cache: "MISS"` and the repeat should report `"HIT"`. `meta.routeNode` and the gateway log's `route=...` field show the ring-selected node. Query variations may route to different nodes. These use development-only credentials; do not expose cache-node ports publicly without appropriate network controls.

### MongoDB Atlas

1. Set `MONGODB_URI` to your Atlas connection string in the environment or a local `.env` file. Never commit `.env` or paste the URI into source files.
2. Set `MONGODB_DB` to the database name you want (default: `distributed_cache`).
3. Ensure the Atlas network access list allows the machine running the gateway, then start with `npm start`.

The gateway reuses one MongoDB client for its lifetime. When `MONGODB_URI` is set, startup loads only the `documents` collection into the search index; it does not read or seed from `corpus.json`. Documents should contain `title` and `text`, with `id` or MongoDB's `_id` serving as the document ID. An empty collection starts with an empty index and can be populated through the API or Atlas. Adding/deleting documents through the API writes to MongoDB before updating the in-memory index; persistence errors fail the request rather than pretending the write succeeded. With `MONGODB_URI` unset, the server uses the local JSON corpus, so configure Atlas before deleting that file.

Searches do not query MongoDB on each cache miss: the full document corpus is indexed in gateway memory at startup, and cache misses run the search against that in-memory index. Atlas is the durable origin for startup loads and document mutations.
