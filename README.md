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

## Planned

- Multiple distributed cache nodes over raw TCP/IP sockets.
- Consistent-hash routing across cache nodes.
- Node health checking, failure handling, and optional cross-node replication.
- Versioned cache keys and persistent corpus/version storage.
- A live React control-plane dashboard showing the hash ring, per-node stats, and node failures.
- Production deployment configuration and distributed cache observability.

## Tech stack

- Backend: Node.js and Express
- Frontend: React and Vite
- Data structures: hash maps, sets, and doubly linked lists

## Running

```bash
npm start
npm test
```

The server reads `PORT`, `CACHE_CAPACITY`, `CACHE_TTL_MS`, `CACHE_MAX_BYTES`, and `CORPUS_PATH` environment variables.
