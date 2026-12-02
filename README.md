# Distributed Cache System

An in-memory cache and full-text search project built with Node.js and Express.

## What exists today

- A full-text search engine with text tokenization, stop-word removal, an inverted index, and smoothed TF-IDF scoring.
- A custom LRU cache implemented with a hash map and doubly linked list.
- Cache entry TTLs, hit/miss statistics, byte accounting, entry-count capacity, and byte-size capacity.
- Single-flight request coalescing for cache misses.
- A cache-aside `/api/search` endpoint. Query tokens are normalized and de-duplicated, and equivalent queries reuse cache entries.
- Cache management and document endpoints for inspection, manual writes, resizing, flushing, adding documents, and deleting documents.
- Write-through invalidation: cache entries are cleared after corpus document changes.
- A React search frontend in `frontend/` with debounced search, pagination, latency, and cache hit/miss badges.
- Pagination, query validation, rate limiting, CORS, and cache status headers.
- Raw TCP wire protocol specification in `PROTOCOL.md`.
- Optional MongoDB Atlas persistence for the document corpus. The gateway loads documents into its in-memory search index at startup; cache nodes remain opaque key-value stores.

## Planned

- Multiple distributed cache nodes over raw TCP/IP sockets.
- Consistent-hash routing across cache nodes.
- Node health checking, failure handling, and optional cross-node replication.
- Versioned cache keys and durable index-version tracking.
- A live React control-plane dashboard showing the hash ring, per-node stats, and node failures.
- Production deployment configuration and distributed cache observability.

## Tech stack

- Backend: Node.js and Express
- Persistence: MongoDB Atlas (optional)
- Frontend: React and Vite
- Data structures: hash maps, sets, and doubly linked lists

## Running

```bash
npm start
npm test
```

The server reads `PORT`, `CACHE_CAPACITY`, `CACHE_TTL_MS`, `CACHE_MAX_BYTES`, and `CORPUS_PATH` environment variables.

### MongoDB Atlas

1. Copy `.env.example` to `.env` and replace the placeholders with your Atlas connection string. Never commit `.env` or paste the URI into source files.
2. Set `MONGODB_DB` to the database name you want (default: `distributed_cache`).
3. Ensure the Atlas network access list allows the machine running the gateway, then start with `npm start`.

The gateway reuses one MongoDB client for its lifetime. On startup it loads the `documents` collection into the search index. If that collection is empty, the current `CORPUS_PATH` corpus is inserted once as initial data. Adding/deleting documents through the API writes to MongoDB before updating the in-memory index; persistence errors fail the request rather than pretending the write succeeded. With `MONGODB_URI` unset, the server continues to use the local JSON corpus.

Searches do not query MongoDB on each cache miss: the full document corpus is indexed in gateway memory at startup, and cache misses run the search against that in-memory index. Atlas is the durable origin for startup loads and document mutations.
