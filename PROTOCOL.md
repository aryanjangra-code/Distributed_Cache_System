# Cache Node TCP Wire Protocol (`PROTOCOL.md`)

> **Status:** Approved / Finalized for Step 2 implementation (Roadmap Step 1 — refined from Section 7 of the Handoff Specification).

---

## 1. Overview & Design Principles

- **Transport:** Raw TCP (`node:net`), UTF-8 text stream.
- **Shared-Nothing Cache Nodes:** A cache node is a simple, isolated key-value store backed by `LRUCache` (`lru.js`). It stores **opaque UTF-8 string values** under string keys—it never parses JSON payloads, never touches MongoDB or the search index, and never communicates with other cache nodes.
- **Gateway / Client Responsibility:** The gateway (`server.js` + `RemoteCache`) handles query normalization, JSON serialization/deserialization, consistent-hash routing, single-flight coalescing, and health checking.

---

## 2. Framing & Connection Lifecycle

- **NDJSON Framing:** Every message (request or response) is a single compact JSON object terminated by a newline character (`\n`, `0x0A`).
  - Values are strings inside a JSON object, so `JSON.stringify` automatically escapes any `\n` or `\r` inside cached payloads.
  - Parsers strip an optional trailing `\r` (`\r\n`) before parsing to tolerate manual `nc`/`telnet` testing, while compliant clients and servers always emit `\n`.
- **Line-Length Caps:**
  - **Node incoming request limit:** `131072` bytes (`128 KB`) per line, including `\n`. Because max `value` is `64 KB` (`65536` bytes), `128 KB` gives headroom for JSON escaping and envelope fields while protecting node memory from unbounded line buffers. If a client sends more than `131072` bytes without `\n` (or a line exceeding `131072` bytes), the node immediately closes the TCP socket (`socket.destroy()`).
  - **Client incoming response limit:** `4194304` bytes (`4 MB`) per line so admin `ENTRIES` responses (when `includeValues: true` is requested) do not trip the `128 KB` request limit.
- **Request Multiplexing (`id`):**
  - Every request must include `"id"`: a non-negative safe integer (`Number.isSafeInteger(id) && id >= 0`).
  - Every response echoes the request's `"id"`. This allows one pooled TCP connection per node to carry multiple concurrent in-flight requests and match responses out of order.
  - If a request cannot be parsed as JSON or lacks a valid `"id"`, the node responds with `"id": null` and error code `BAD_REQUEST`.
- **Connection Behavior:** Persistent connections are expected (one pooled client per node in the router). On `SIGTERM`/`SIGINT`, the node stops accepting new connections, lets in-flight responses flush, and closes open sockets cleanly.
- **Gateway Client Timeouts:** `TcpCacheClient` bounds each TCP connection attempt with `connectTimeoutMs` (default `200 ms`). The connect timeout defaults to the request `timeoutMs`; both can be configured independently by the gateway. A timeout destroys the socket and rejects pending requests instead of waiting indefinitely.

---

## 3. Limits & Validation Rules

| Limit / Parameter | Value | Notes |
| --- | --- | --- |
| `MAX_REQUEST_LINE_BYTES` | `131072` (128 KB) | Node closes socket immediately if exceeded |
| `MAX_RESPONSE_LINE_BYTES` | `4194304` (4 MB) | Client socket cap for responses such as `ENTRIES` |
| `MAX_KEY_BYTES` | `1024` bytes | Key must be a non-empty string (`1..1024` UTF-8 bytes) |
| `MAX_VALUE_BYTES` | `65536` (64 KB) | Matches `MAX_CACHE_VALUE_BYTES` in `server.js`; `value` must be a `string` |
| `MAX_TTL_MS` | `2147483647` (~24.8 days) | Matches `server.js` bounds; `ttlMs` must be positive finite number (`1..2147483647`) or `null` |
| `MAX_ENTRIES_LIMIT` | `1000` | Upper bound for `ENTRIES` `limit` parameter (default `50`) |
| `MAX_CAPACITY` | `100000` | Upper bound for `RESIZE` `capacity` (`1..100000`) |

---

## 4. Node Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ID` | `"node-1"` | Unique node identifier returned in `PING` and `STATS` |
| `NODE_HOST` | `"127.0.0.1"` | Bind address (`0.0.0.0` inside Docker) |
| `NODE_PORT` | `7001` | TCP listen port (`0` allowed in tests for ephemeral port) |
| `NODE_SECRET` | `""` (empty = auth disabled) | Shared secret required by `AUTH` when non-empty |
| `CACHE_CAPACITY` | `50` | Maximum number of cached entries (`1..100000`) |
| `CACHE_MAX_BYTES` | `16777216` (16 MB) | Maximum total cached value bytes (`maxBytes` in `LRUCache`; aligned with `server.js`) |
| `CACHE_TTL_MS` | `null` (no default expiry) | Default TTL in milliseconds for `SET` when `ttlMs` is omitted |
| `SWEEP_INTERVAL_MS` | `10000` (10s) | Interval for background `purgeExpired()` timer (`unref()`ed on shutdown) |

> **Note:** In Docker / free-tier containers (e.g., 512 MB RAM), size `CACHE_MAX_BYTES` well below the container RAM limit so V8 heap and Node runtime stay safe.

---

## 5. Commands

### 5.1 `AUTH`
Authenticate a newly opened connection when `NODE_SECRET` is configured. Must be the **first** command sent on the socket when authentication is enabled.

- **Request:**
  ```json
  {"id":1,"cmd":"AUTH","secret":"my-shared-secret"}
  ```
- **Success Response:**
  ```json
  {"id":1,"ok":true}
  ```
- **Behavior & Errors:**
  - If `NODE_SECRET` is set and any command other than `AUTH` arrives first -> `UNAUTHORIZED`.
  - If `secret` is missing, not a string, or does not match `NODE_SECRET` (compared in constant time via `crypto.timingSafeEqual` on equal-length digests/buffers) -> `UNAUTHORIZED`.
  - Re-sending `AUTH` on an already authenticated socket re-validates `secret` (`ok: true` on match, `UNAUTHORIZED` on mismatch).
  - If `NODE_SECRET` is unset/empty, `AUTH` still succeeds (`{"id":1,"ok":true}`) so clients do not break across environments.

---

### 5.2 `PING`
Health check and node identity verification.

- **Request:**
  ```json
  {"id":2,"cmd":"PING"}
  ```
- **Success Response:**
  ```json
  {"id":2,"ok":true,"nodeId":"a"}
  ```

---

### 5.3 `GET`
Fetch a cached string value by key. Refreshes LRU recency (`hits` + `lastAccessedAt`) on hit; evicts lazily if expired.

- **Request:**
  ```json
  {"id":3,"cmd":"GET","key":"search:v3:hooks react"}
  ```
- **Hit Response:**
  ```json
  {"id":3,"ok":true,"hit":true,"value":"[{\"id\":12,\"score\":0.4821,\"matchedTerms\":[\"hooks\",\"react\"]}]"}
  ```
- **Miss (or Expired) Response:**
  ```json
  {"id":3,"ok":true,"hit":false}
  ```
- **Errors:** `BAD_REQUEST` if `key` is missing, non-string, empty, or exceeds `MAX_KEY_BYTES`.

---

### 5.4 `SET`
Store or overwrite an opaque string value under `key`, optionally overriding the node's default TTL. Evicts LRU entries until both `capacity` and `maxBytes` hold.

- **Request:**
  ```json
  {"id":4,"cmd":"SET","key":"search:v3:hooks react","value":"[{\"id\":12,\"score\":0.4821}]","ttlMs":60000}
  ```
  - `value`: **required** UTF-8 `string` (`<= 65536` bytes and `<= CACHE_MAX_BYTES`).
  - `ttlMs`: **optional**.
    - Omitted (`undefined`): uses node's `CACHE_TTL_MS`.
    - `null`: entry never expires (`expiresAt = null` in `LRUCache`).
    - Number: positive finite number (`1..2147483647`).
- **Success Response:**
  ```json
  {"id":4,"ok":true}
  ```
- **Oversized-Value Guarantee:** If `sizeBytes > MAX_VALUE_BYTES` or `sizeBytes > node.maxBytes`, the node returns `VALUE_TOO_LARGE` **without deleting or modifying any existing value** already stored under `key` (enforced by `LRUCache.set()`).
- **Errors:**
  - `BAD_REQUEST`: invalid `key`, or missing/non-string `value`.
  - `VALUE_TOO_LARGE`: `Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES` (65,536 bytes) or `> node.maxBytes`.
  - `INVALID_TTL`: `ttlMs` is present and neither `null` nor a positive finite number in `1..2147483647`.

---

### 5.5 `DEL`
Remove a single key from the cache.

- **Request:**
  ```json
  {"id":5,"cmd":"DEL","key":"search:v3:hooks react"}
  ```
- **Success Response:**
  ```json
  {"id":5,"ok":true,"deleted":true}
  ```
- **Errors:** `BAD_REQUEST` if `key` is invalid.

---

### 5.6 `HAS`
Check whether a live (non-expired) key exists **without** changing LRU recency or hit/miss counters.

- **Request:**
  ```json
  {"id":6,"cmd":"HAS","key":"search:v3:hooks react"}
  ```
- **Success Response:**
  ```json
  {"id":6,"ok":true,"has":true}
  ```
- **Errors:** `BAD_REQUEST` if `key` is invalid.

---

### 5.7 `FLUSH`
Remove all entries from this node's cache. Cumulative stats counters (`hits`, `misses`, `evictions`, `expirations`) are preserved.

- **Request:**
  ```json
  {"id":7,"cmd":"FLUSH"}
  ```
- **Success Response:**
  ```json
  {"id":7,"ok":true,"removed":14}
  ```

---

### 5.8 `STATS`
Return node health/traffic metrics and `LRUCache.stats()` snapshot (running `purgeExpired()` first so `size` and `bytesUsed` reflect live entries).

- **Metrics calculation:** `opsPerSec` is `Number((totalCommands / Math.max(1, uptimeSeconds)).toFixed(2))`, counting all dispatched commands since node boot.
- **Request:**
  ```json
  {"id":8,"cmd":"STATS"}
  ```
- **Success Response:**
  ```json
  {
    "id": 8,
    "ok": true,
    "stats": {
      "nodeId": "a",
      "uptimeSeconds": 142,
      "openConnections": 1,
      "opsPerSec": 18.4,
      "size": 24,
      "capacity": 50,
      "utilization": 48,
      "hits": 190,
      "misses": 35,
      "lookups": 225,
      "sets": 41,
      "evictions": 2,
      "expirations": 5,
      "hitRate": 0.8444,
      "bytesUsed": 18420,
      "maxBytes": 16777216,
      "defaultTtlMs": 300000
    }
  }
  ```

---

### 5.9 `ENTRIES`
Return live entries ordered from **MRU to LRU** for the admin/dashboard inspector.

- **Request:**
  ```json
  {"id":9,"cmd":"ENTRIES","limit":50,"includeValues":false}
  ```
  - `limit`: **optional** positive integer (`1..1000`, default `50`).
  - `includeValues`: **optional** boolean (default `false`). By default each entry includes `preview` (first `180` characters) to keep inspector payloads compact; set `includeValues: true` to include full `value` strings.
- **Success Response:**
  ```json
  {
    "id": 9,
    "ok": true,
    "entries": [
      {
        "key": "search:v3:hooks react",
        "rank": 1,
        "preview": "[{\"id\":12,\"score\":0.4821}]",
        "hits": 7,
        "sizeBytes": 28,
        "ttlMs": 60000,
        "ttlRemainingMs": 42150,
        "createdAt": "2026-12-02T05:30:00.000Z",
        "lastAccessedAt": "2026-12-02T05:30:17.850Z",
        "expiresAt": "2026-12-02T05:31:00.000Z"
      }
    ]
  }
  ```
- **Errors:** `BAD_REQUEST` if `limit` is not an integer in `1..1000` or `includeValues` is provided and not a boolean.

---

### 5.10 `RESIZE`
Update `capacity` and/or `maxBytes` at runtime, immediately evicting LRU entries until both limits hold.

- **Request:**
  ```json
  {"id":10,"cmd":"RESIZE","capacity":100,"maxBytes":8388608}
  ```
  - At least one of `capacity` or `maxBytes` must be present.
  - `capacity`: integer `1..100000` (not `null`).
  - `maxBytes`: `null` (disable byte cap) or integer `1..2147483647`.
- **Success Response:**
  ```json
  {
    "id": 10,
    "ok": true,
    "capacity": 100,
    "maxBytes": 8388608,
    "evicted": [],
    "expiredKeys": []
  }
  ```
- **Errors:** `BAD_REQUEST` if neither field is provided or either value fails validation.

---

## 6. Error Envelope & Error Codes

Every failed command returns:

```json
{
  "id": 11,
  "ok": false,
  "error": {
    "code": "VALUE_TOO_LARGE",
    "message": "value exceeds 65536 bytes"
  }
}
```

| Code | Trigger |
| --- | --- |
| `BAD_REQUEST` | Invalid JSON syntax, missing/invalid `id` or `cmd`, invalid `key`/`value`/`limit`/`includeValues`/`capacity`/`maxBytes` |
| `UNAUTHORIZED` | Missing `AUTH` before commands when `NODE_SECRET` is configured, or wrong `secret` |
| `UNKNOWN_COMMAND` | `cmd` is not one of the 10 supported commands (case-sensitive uppercase) |
| `VALUE_TOO_LARGE` | `value` exceeds `65536` UTF-8 bytes or exceeds the node's configured `maxBytes` |
| `INVALID_TTL` | `ttlMs` is present and not `null` or a positive finite number in `1..2147483647` |
| `INTERNAL` | Unexpected server error (stack trace is logged locally, never sent over TCP) |

---

## 7. Multi-Command Session Example

```text
Client -> Node: {"id":1,"cmd":"AUTH","secret":"dev-secret"}\n
Node -> Client: {"id":1,"ok":true}\n

Client -> Node: {"id":2,"cmd":"PING"}\n
Node -> Client: {"id":2,"ok":true,"nodeId":"a"}\n

Client -> Node: {"id":3,"cmd":"SET","key":"search:v1:node.js","value":"[{\"id\":1,\"score\":0.91}]","ttlMs":60000}\n
Node -> Client: {"id":3,"ok":true}\n

Client -> Node: {"id":4,"cmd":"GET","key":"search:v1:node.js"}\n
Node -> Client: {"id":4,"ok":true,"hit":true,"value":"[{\"id\":1,\"score\":0.91}]"}\n

Client -> Node: {"id":5,"cmd":"GET","key":"search:v1:missing"}\n
Node -> Client: {"id":5,"ok":true,"hit":false}\n

Client -> Node: {"id":6,"cmd":"BADCMD"}\n
Node -> Client: {"id":6,"ok":false,"error":{"code":"UNKNOWN_COMMAND","message":"Unknown command: BADCMD"}}\n
```

## 8. Connection Safety Limits

Cache nodes enforce the following safety limits:

| Limit | Default |
| --- | --- |
| `MAX_CONNECTIONS` | 64 concurrent sockets |
| `AUTH_TIMEOUT_MS` | 5000 ms |
| `IDLE_TIMEOUT_MS` | 60000 ms |
| `MAX_AUTH_FAILURES` | 5 failures on one connection |

A connection without a successful AUTH response after `AUTH_TIMEOUT_MS` is destroyed. An idle authenticated or unauthenticated connection is destroyed after `IDLE_TIMEOUT_MS`. A connection that exceeds the failed-AUTH limit is destroyed.

## 9. Additive Maintenance Commands

These commands are additive; old nodes may answer `UNKNOWN_COMMAND`, and gateways must tolerate that response.

### 9.1 `PURGE_EXPIRED`

Request:

```json
{"id":12,"cmd":"PURGE_EXPIRED"}
```

Response:

```json
{"id":12,"ok":true,"removed":3}
```

### 9.2 `RESET_STATS`

Request:

```json
{"id":13,"cmd":"RESET_STATS"}
```

Response:

```json
{"id":13,"ok":true}
```
