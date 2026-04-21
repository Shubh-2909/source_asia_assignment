# Design Document — Rate-Limited API Service

> This document explains every major design decision in depth, covers trade-offs, answers common interview-style questions, and describes what a production evolution of this system would look like.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Rate Limiting: Algorithm Comparison](#2-rate-limiting-algorithm-comparison)
3. [Why Redis for Rate Limiting?](#3-why-redis-for-rate-limiting)
4. [Atomic Operations: The Concurrency Problem](#4-atomic-operations-the-concurrency-problem)
5. [Sliding Window Implementation (Lua Script)](#5-sliding-window-implementation-lua-script)
6. [Why PostgreSQL for Stats?](#6-why-postgresql-for-stats)
7. [Layered Architecture (Repository → Service → Controller)](#7-layered-architecture)
8. [Connection Pooling](#8-connection-pooling)
9. [Fail-Open vs Fail-Closed](#9-fail-open-vs-fail-closed)
10. [HTTP Response Headers](#10-http-response-headers)
11. [Input Validation Strategy](#11-input-validation-strategy)
12. [Error Handling Strategy](#12-error-handling-strategy)
13. [Graceful Shutdown](#13-graceful-shutdown)
14. [Security Considerations](#14-security-considerations)
15. [Scalability Path](#15-scalability-path)
16. [Bonus: Queue / Retry Architecture](#16-bonus-queue--retry-architecture)
17. [Cloud Deployment on Azure](#17-cloud-deployment-on-azure)
18. [Limitations & Honest Trade-offs](#18-limitations--honest-trade-offs)
19. [What I Would Improve With More Time](#19-what-i-would-improve-with-more-time)

---

## 1. System Overview

```
┌──────────────────────────────────────────────────────┐
│                     Node.js Process                  │
│                                                      │
│  POST /request                                       │
│    ▼ express-validator (422 on bad input)            │
│    ▼ rateLimiter middleware                          │
│       └─► Redis EVAL (Lua) ──► atomic window check  │
│           429 if exceeded; else passes through       │
│    ▼ requestController                               │
│    ▼ requestService                                  │
│    ▼ requestRepository ──► PostgreSQL INSERT         │
│                                                      │
│  GET /stats                                          │
│    ▼ requestController                               │
│    ▼ requestService                                  │
│       ├─► requestRepository ──► PostgreSQL SELECT    │
│       └─► Redis EVAL (read-only window count)        │
└──────────────────────────────────────────────────────┘
```

**Key invariant:** The rate-limit decision (Redis) and the durable record (PostgreSQL) are separate concerns with different consistency requirements. Redis provides low-latency, atomically-correct counting; Postgres provides durability and queryability.

---

## 2. Rate Limiting: Algorithm Comparison

### Fixed Window Counter

```
Window:  |---- 00:00 - 01:00 ----|---- 01:00 - 02:00 ----|
         limit=5                   limit=5

Requests:  3 requests at 00:59 → allowed (3/5)
           3 requests at 01:01 → allowed (3/5)
           Total in 2 seconds: 6 — exceeds the intended limit!
```

**Problem:** At window boundaries, a user can fire 2× the limit in a very short burst.

**Implementation:** `INCR rl:{userId}:{windowId}` + `EXPIRE`. Simple and very fast. Good enough for most applications.

---

### Sliding Window Log

```
Window slides with current time:
  now=10:30:45 → window covers [10:29:45, 10:30:45]
  Evict all entries older than 10:29:45
  Count remaining → accurate current load
```

**This is what we implemented.** Uses a Redis sorted set where the score is the Unix timestamp in ms. Atomically:
1. `ZREMRANGEBYSCORE` — evict expired entries
2. `ZCARD` — count remaining
3. `ZADD` — record new entry (only if allowed)

**Pros:** Perfectly accurate at every point in time. No boundary bursting.
**Cons:** O(log N) per request vs O(1) for fixed window. Higher memory per user (sorted set vs single integer). For most use cases the difference is negligible.

---

### Token Bucket

```
Capacity: 5 tokens
Refill:   1 token/12s (5 per minute)

Allows bursts up to capacity, then throttles to refill rate.
```

Good for allowing short bursts (e.g., a user can fire 5 requests instantly after being idle) while still enforcing a sustained rate. More complex to implement atomically in Redis.

---

### Leaky Bucket

Processes requests at a fixed rate regardless of arrival pattern. Good for smoothing traffic to a downstream service. Not appropriate here because we want to allow short bursts within the window.

---

### Decision: Sliding Window

We chose the sliding window because the requirement says "5 requests per user per minute" — which implies the limit must hold at **every point in time**, not just at clock-minute boundaries. The sliding window is the only algorithm that satisfies this precisely.

---

## 3. Why Redis for Rate Limiting?

| Requirement | Redis solution |
|---|---|
| **Sub-millisecond latency** | In-memory data structure; typical EVAL round-trip < 1 ms on local network |
| **Atomic operations** | Lua scripts run atomically — no race conditions between concurrent requests |
| **TTL/expiry** | `PEXPIRE` automatically cleans up expired windows; no cron job needed |
| **Shared state across processes** | Multiple Node.js instances (scaled horizontally) all hit the same Redis |
| **Simplicity** | No need for a distributed lock manager; Redis's single-threaded model does the job |

**Why not keep counters in PostgreSQL?**

A Postgres `SELECT + UPDATE` requires a transaction with a row-level lock. Under high concurrency this creates lock contention and is orders of magnitude slower than a Redis `EVAL`. Additionally, Postgres isn't designed for high-frequency tiny writes — each rate-limit check would add a write to the WAL, vacuum pressure, etc.

**Why not keep counters in memory (Node.js process)?**

In-process memory doesn't survive process restarts and isn't shared between multiple Node.js instances (workers, replicas). A single-process app with in-memory state is not horizontally scalable.

---

## 4. Atomic Operations: The Concurrency Problem

### The Race Condition Without Atomicity

```
Time  │  Request A (user "alice")  │  Request B (user "alice")
──────┼────────────────────────────┼────────────────────────────
 t0   │  ZCARD → 4                 │
 t1   │                            │  ZCARD → 4
 t2   │  count(4) < limit(5) ✓     │
 t3   │                            │  count(4) < limit(5) ✓
 t4   │  ZADD (now at 5)           │
 t5   │                            │  ZADD (now at 6!) 💥
```

Both requests read a count of 4, both decide they're under the limit, and both are accepted — resulting in 6 total requests in the window.

### How Our Lua Script Fixes This

Redis processes commands sequentially. When a Lua script is executing, no other command can run on that Redis instance. So the entire ZREMRANGEBYSCORE → ZCARD → ZADD sequence is a single, uninterruptible operation:

```
Redis single thread:
  [Request A's Lua] → [Request B's Lua] → [Request C's Lua]
  (never interleaved)
```

Request A finishes its Lua script (count becomes 5), then Request B's Lua runs (reads count=5, rejects). Perfectly correct.

---

## 5. Sliding Window Implementation (Lua Script)

```lua
local key      = KEYS[1]           -- "rl:alice"
local now      = tonumber(ARGV[1]) -- current Unix ms (from Node.js)
local windowMs = tonumber(ARGV[2]) -- 60000
local limit    = tonumber(ARGV[3]) -- 5
local uniqueId = ARGV[4]           -- "1705312200000-<uuid>"

-- Step 1: Evict stale entries
redis.call('ZREMRANGEBYSCORE', key, 0, now - windowMs)

-- Step 2: Count remaining (requests inside the rolling window)
local count = redis.call('ZCARD', key)

if count < limit then
  -- Step 3: Record this request with its timestamp as the score
  redis.call('ZADD', key, now, uniqueId)
  -- Keep the key alive slightly longer than the window
  redis.call('PEXPIRE', key, windowMs + 1000)
  return {1, count + 1, 0}   -- allowed, newCount, retryAfterMs=0
else
  -- Step 4: Calculate when the oldest entry will leave the window
  local oldest = tonumber(redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')[2])
  local retryAfter = (oldest + windowMs) - now
  return {0, count, retryAfter}   -- denied, count, retryAfterMs
end
```

**Why is `uniqueId` `{timestamp}-{uuid}` rather than just `{timestamp}`?**

Multiple requests can arrive within the same millisecond. If two requests use the same score AND the same member string, the second `ZADD` would overwrite the first (Redis sorted sets deduplicate by member). By appending a UUID we guarantee uniqueness even at sub-millisecond granularity.

**Why `PEXPIRE windowMs + 1000` rather than `windowMs`?**

If we set the TTL exactly equal to the window, a key might expire slightly before all its entries are old enough to be evicted by `ZREMRANGEBYSCORE`, due to clock jitter. The +1000 ms buffer ensures cleanup happens correctly.

---

## 6. Why PostgreSQL for Stats?

| Concern | PostgreSQL |
|---|---|
| **Durability** | WAL-based crash recovery; data survives restarts |
| **Rich aggregation** | `COUNT(*) FILTER (WHERE status = 'success')` in one query |
| **Historical queries** | Time-range filters, window functions for trend analysis |
| **JSONB payload storage** | GIN-indexed JSONB allows future queries on payload fields |
| **ACID guarantees** | Concurrent inserts are safe; no duplicate rows |

**Schema design decisions:**

- `UUID` primary key generated in Node.js (not a Postgres SERIAL). This avoids sequence contention under high insert concurrency and means the ID is known before the insert completes (useful for returning it to the caller immediately).
- `JSONB` for payload (not `TEXT`). JSONB is stored in a decomposed binary format: faster to query, supports indexing, and validates that the input is valid JSON.
- `BRIN` index on `created_at`. BRIN (Block Range INdex) works perfectly for append-only time-series data because new rows always have the highest timestamps. A BRIN index is orders of magnitude smaller than a B-tree index on the same column.
- Composite B-tree on `(user_id, created_at DESC)` for the paginated history query pattern.

---

## 7. Layered Architecture

```
HTTP Layer   (src/routes, src/middleware)
     │
Controller   (src/controllers)         ← parse HTTP, validate, serialise response
     │
Service      (src/services)            ← business logic, orchestration
     │
Repository   (src/repositories)        ← all SQL, no business logic
     │
Database     (PostgreSQL / Redis)
```

### Why layers matter

**Testability:** You can unit-test `requestService.getStats()` by mocking `requestRepository` — no database needed, tests run in milliseconds.

**Replaceability:** Want to switch from PostgreSQL to CockroachDB? Change `requestRepository.js` only. The service and controller don't know what database is being used.

**Single Responsibility:** Each layer has exactly one reason to change. A new business rule changes the service. A new API endpoint changes the controller and routes. A new query changes the repository.

---

## 8. Connection Pooling

```js
const pool = new Pool({ max: 20, idleTimeoutMillis: 30000 });
```

Opening a new TCP connection to PostgreSQL takes ~50–100 ms (TLS handshake, authentication, session setup). For an API that handles hundreds of requests per second this is unacceptable.

A connection pool keeps `max` connections alive and reuses them across requests. When all connections are busy, new requests wait in a queue (up to `connectionTimeoutMillis`).

**Sizing the pool:** `max` should be ≤ `Postgres max_connections / number_of_app_instances`. The default Postgres `max_connections` is 100. With one app instance and 20 pool connections, we leave 80 for other tools (psql, monitoring, etc.).

---

## 9. Fail-Open vs Fail-Closed

When the rate limiter can't reach Redis (network partition, Redis restart), we have two choices:

| Strategy | Behaviour | Use case |
|---|---|---|
| **Fail-open** | Allow the request; log the error | General web APIs, where availability > strict enforcement |
| **Fail-closed** | Reject the request (503) | Payment processors, security-critical endpoints |

**We chose fail-open.** The reasoning: a Redis outage should not cause the entire API to return errors. The risk is a short window where rate limits aren't enforced. For a general-purpose API this is the right trade-off.

To switch to fail-closed, change the catch block in `rateLimiter.js`:

```js
} catch (err) {
  logger.error('Rate limiter Redis error — failing CLOSED', { error: err.message });
  return res.status(503).json({ success: false, error: 'Service temporarily unavailable' });
}
```

---

## 10. HTTP Response Headers

Following [RFC 6585](https://datatracker.ietf.org/doc/html/rfc6585) and [IETF Rate Limit Headers draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/):

| Header | Meaning |
|---|---|
| `X-RateLimit-Limit` | Maximum requests allowed in the window |
| `X-RateLimit-Remaining` | Requests left in the current window |
| `X-RateLimit-Window` | Window duration (e.g., `60s`) |
| `Retry-After` | Seconds until the client can retry (on 429 only) |

These headers allow clients to implement proactive back-off without needing to wait for a 429.

---

## 11. Input Validation Strategy

We use `express-validator` for declarative, chainable validation rules defined alongside the controller. Validation happens **before** rate limiting so that a malformed request doesn't consume a rate-limit token.

```
Request arrives
  │
  ▼ express-validator chains
  ├── Invalid → 422 Unprocessable Entity (no rate-limit token consumed)
  └── Valid   → rateLimiter middleware
                  ├── Exceeded → 429 Too Many Requests
                  └── OK       → controller
```

Validation rules are co-located with the controller (not scattered across middleware files), making them easy to review and update.

---

## 12. Error Handling Strategy

All unhandled errors bubble up to the centralised `errorHandler` middleware:

```js
app.use(errorHandler); // must be last
```

The handler distinguishes:
- **4xx (operational):** safe to expose the message to the client
- **5xx (programmer/unexpected):** in production, only return `"Internal Server Error"`; in development, include the stack trace for debugging

This prevents accidentally leaking internal details (file paths, query text, environment variables) to external callers.

---

## 13. Graceful Shutdown

```
SIGTERM / SIGINT
  │
  ▼ server.close()          ← stop accepting new connections
  │  (in-flight requests complete)
  ▼ pool.end()              ← drain PostgreSQL pool
  ▼ redisClient.quit()      ← send QUIT to Redis (waits for pending commands)
  ▼ process.exit(0)
```

Without graceful shutdown, abrupt process termination leaves:
- In-flight HTTP requests with no response (client errors)
- Open database connections (Postgres connection count doesn't drop until timeout)
- Redis commands stuck in the pipeline buffer

A 10-second forced-exit timer ensures the process doesn't hang forever if shutdown stalls.

---

## 14. Security Considerations

| Risk | Mitigation |
|---|---|
| **HTTP header injection** | `helmet` sets `X-Content-Type-Options`, `X-Frame-Options`, `Strict-Transport-Security`, etc. |
| **Request body DoS** | `express.json({ limit: '1mb' })` — rejects oversized payloads |
| **user_id spoofing** | Currently caller-supplied — must be derived from a verified JWT/API key in production |
| **SQL injection** | Parameterised queries (`$1, $2, ...`) throughout the repository layer |
| **CORS** | Configurable via `CORS_ORIGIN` env var; default is `*` for development only |
| **Dependency vulnerabilities** | Use `npm audit` and Dependabot in CI |

---

## 15. Scalability Path

### Horizontal scaling (multiple Node.js instances)

All instances share the same Redis and PostgreSQL, so rate limiting remains correct:

```
Load Balancer
   ├── Node.js instance 1 ─┐
   ├── Node.js instance 2 ─┼──► Redis  (shared window counters)
   └── Node.js instance 3 ─┘──► PostgreSQL (shared request log)
```

### Redis clustering

For very high throughput, a Redis Cluster can be used. The Lua script uses a single key per user (`rl:{userId}`), so all KEYS in the script hash to the same slot — Cluster-compatible without modification.

### Read replicas for stats

`GET /stats` queries can be routed to a PostgreSQL read replica to offload the primary and improve latency.

### Caching hot stats

`GET /stats?user_id=X` for high-traffic users could be cached in Redis with a 5-second TTL to avoid a Postgres query on every request.

---

## 16. Bonus: Queue / Retry Architecture

For use-cases where the request `payload` triggers expensive downstream work (calling third-party APIs, sending emails, etc.), a queue decouples receipt from processing:

```
POST /request
  │
  ▼ Rate limit check (Redis)
  │
  ▼ Enqueue job (BullMQ → Redis)
  │
  └─► 202 Accepted (immediate response to caller)

BullMQ Worker (separate process)
  │
  ▼ Process job (call downstream API)
  │
  ├── Success → mark complete in DB
  └── Failure → retry with exponential back-off (up to N attempts)
               → dead-letter queue after max retries
```

**BullMQ** is the recommended library. It uses Redis as its backing store (same Redis instance, different key prefix) and provides:
- Configurable retry strategies (exponential back-off, fixed delay)
- Priority queues
- Rate-limited queues (process at most X jobs/second)
- Job progress tracking and history

**Implementation sketch:**

```js
// src/queues/requestQueue.js
const { Queue } = require('bullmq');
const { redisClient } = require('../config/redis');

const requestQueue = new Queue('api-requests', { connection: redisClient });

// In requestService.processRequest():
await requestQueue.add('process', { userId, payload }, {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: 100,
  removeOnFail: 500,
});
```

---

## 17. Cloud Deployment on Azure

### Option A: Azure Container Apps (simplest)

```yaml
# azure-container-apps.yml (GitHub Actions)
- name: Deploy to Azure Container Apps
  uses: azure/container-apps-deploy-action@v1
  with:
    acrName: myregistry
    containerAppName: rate-limited-api
    resourceGroup: my-rg
    imageToDeploy: myregistry.azurecr.io/rate-limited-api:${{ github.sha }}
    environmentVariables: |
      DB_HOST=secretref:db-host
      REDIS_HOST=secretref:redis-host
```

Services:
- **Azure Container Apps** — managed serverless containers with built-in HTTPS, autoscaling
- **Azure Cache for Redis** — managed Redis with persistence, replication, geo-redundancy
- **Azure Database for PostgreSQL Flexible Server** — fully managed Postgres with automated backups, high availability
- **Azure Container Registry** — private Docker registry

### Option B: Azure Kubernetes Service (AKS)

For more control: deploy as a `Deployment` with a `HorizontalPodAutoscaler`, use Azure Redis Cache and Azure Postgres as external services.

### CI/CD Pipeline

```
Push to main
  ├── GitHub Actions: npm test
  ├── GitHub Actions: docker build + push to ACR
  └── GitHub Actions: az containerapp update → rolling deploy
```

---

## 18. Limitations & Honest Trade-offs

### Rate-limited requests not persisted

The current implementation rejects rate-limited requests at the middleware layer before the service is called. The `rate_limited_requests` column in the DB stats will always be 0.

**Fix:** Add a lightweight fire-and-forget insert in the rate limiter middleware:

```js
// In rateLimiter.js, inside the "limit exceeded" branch:
repo.createRequest({ id: uuidv4(), userId, payload: {}, status: 'rate_limited', ipAddress })
  .catch((err) => logger.error('Failed to persist rate-limited record', { error: err.message }));
```

The insert is fire-and-forget (no `await`) so it doesn't add latency to the 429 response.

### Redis is a single point of failure

With a single Redis instance and `fail-open` policy:
- Redis down → rate limiting disabled, all requests pass through
- This is acceptable for a general API; unacceptable for a billing/abuse system

**Fix:** Redis Sentinel (automatic failover) or Redis Cluster (sharded HA).

### No user identity verification

`user_id` is a string the caller provides. Any client can claim to be any user. In production:
- Issue API keys
- Validate a signed JWT
- Derive `user_id` from the verified credential (e.g., JWT `sub` claim)

### Clock skew between Node.js and Redis

The Lua script uses `ARGV[1]` (a timestamp from Node.js) rather than `redis.call('TIME')`. If the Node.js server clock drifts from Redis, the window boundaries may be slightly off.

**Fix:** Use Redis server time via `redis.call('TIME')` inside the Lua script for authoritative timestamps. This adds a small overhead but removes the clock-skew dependency.

---

## 19. What I Would Improve With More Time

1. **Tests:** Integration tests (supertest + a real Postgres+Redis in Docker) and unit tests (mock repo in service tests). Load test with `autocannon` to verify the 5-req/min invariant under 50 concurrent clients.

2. **Authentication:** Middleware that validates a JWT (e.g., using `jsonwebtoken`) and sets `req.userId` from the verified token. The rate limiter and controller would then use `req.userId` rather than `req.body.user_id`.

3. **Per-user rate limit tiers:** Store a `rate_limit_tier` in a `users` table. The rate limiter reads the user's tier at request time (cached in Redis with a 60s TTL) and applies the appropriate limit.

4. **Metrics endpoint:** `GET /metrics` in Prometheus text format, exposing `http_requests_total{status, userId}`, `rate_limit_hits_total{userId}`, `db_query_duration_seconds`, `redis_eval_duration_seconds`.

5. **OpenAPI spec:** Auto-generate from express-validator rules using `express-openapi-validator`. Host Swagger UI at `/docs`.

6. **Zero-downtime deploys:** Kubernetes rolling updates with `readinessProbe` on `/health`. New pod only receives traffic once it passes the probe (DB + Redis connected).

7. **Payload processing queue:** BullMQ-based async processing with retry logic (see §16 above).

8. **Distributed tracing:** OpenTelemetry instrumentation with span context propagated through Redis and Postgres calls, exported to Jaeger or Azure Monitor.
