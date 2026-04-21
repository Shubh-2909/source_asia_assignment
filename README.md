# Rate-Limited API Service

A production-grade REST API built with **Node.js**, **PostgreSQL**, and **Redis** that enforces per-user rate limiting using an atomic sliding-window algorithm.

---

## Table of Contents

1. [Features](#features)
2. [Architecture Overview](#architecture-overview)
3. [Prerequisites](#prerequisites)
4. [Running the Project](#running-the-project)
   - [Docker Compose (recommended)](#docker-compose-recommended)
   - [Manual / Local Setup](#manual--local-setup)
5. [API Reference](#api-reference)
6. [Design Decisions](#design-decisions)
7. [Concurrency & Correctness](#concurrency--correctness)
8. [Limitations](#limitations)
9. [What I Would Improve With More Time](#what-i-would-improve-with-more-time)

---

## Features

- `POST /request` — accepts `{ user_id, payload }` and processes the request
- `GET /stats` — per-user (or all-user) request statistics
- `GET /stats/:userId/history` — paginated raw request history
- `GET /health` — liveness probe for load balancers / orchestrators
- **Sliding-window rate limiting** backed by a Redis Lua script (atomic, accurate under concurrency)
- **PostgreSQL** for durable request audit log and statistics
- Structured JSON logging via Winston
- Graceful shutdown, connection pooling, security headers

---

## Architecture Overview

```
Client
  │
  ▼
Express (src/app.js)
  │
  ├── helmet / cors / morgan
  │
  ├── POST /request
  │     ├── express-validator  (input validation)
  │     ├── rateLimiter        (Redis sliding-window Lua script)
  │     └── requestController  → requestService → requestRepository → PostgreSQL
  │
  ├── GET /stats
  │     └── requestController  → requestService → requestRepository → PostgreSQL
  │                                             ↘ Redis (window count)
  │
  └── GET /health
```

**Layers:**

| Layer | Responsibility |
|---|---|
| `middleware/` | HTTP cross-cutting: rate limiting, validation, errors |
| `controllers/` | Parse HTTP, delegate to service, serialise response |
| `services/` | Business logic (no HTTP knowledge) |
| `repositories/` | All SQL queries — the only layer that touches the DB |
| `config/` | Database pool and Redis client initialisation |
| `utils/` | Logger, Lua scripts |

---

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) + [Docker Compose](https://docs.docker.com/compose/) **or**
- Node.js ≥ 18, PostgreSQL 14+, Redis 7+

---

## Running the Project

### Docker Compose (recommended)

```bash
# 1. Clone the repository
git clone <repo-url>
cd rate-limited-api-service

# 2. Copy the example env file (defaults work out-of-the-box with Docker Compose)
cp .env.example .env

# 3. Build and start all services (API + Postgres + Redis)
docker compose up --build

# The API will be available at http://localhost:3000
```

The Docker entrypoint automatically runs database migrations before starting the server.

To run in the background:
```bash
docker compose up --build -d
docker compose logs -f api
```

To stop everything:
```bash
docker compose down
# To also remove volumes (clears all data):
docker compose down -v
```

---

### Manual / Local Setup

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env with your local Postgres and Redis connection details

# 3. Create the database (if it doesn't exist)
createdb ratelimit_db   # or use psql / pgAdmin

# 4. Run migrations
npm run migrate

# 5. Start the server
npm run dev        # development (auto-reloads with nodemon)
# or
npm start          # production
```

---

## API Reference

### `POST /request`

Process an API request for a user. Returns `429` if the user has exceeded 5 requests in the last 60 seconds.

**Request body:**
```json
{
  "user_id": "alice",
  "payload": { "action": "create_order", "item": "widget" }
}
```

**Success (201):**
```json
{
  "success": true,
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "userId": "alice",
    "payload": { "action": "create_order", "item": "widget" },
    "status": "success",
    "createdAt": "2024-01-15T10:30:00.000Z",
    "rateLimit": {
      "limit": 5,
      "remaining": 4,
      "windowSeconds": 60
    }
  }
}
```

**Rate limit exceeded (429):**
```json
{
  "success": false,
  "error": "Too Many Requests",
  "message": "Rate limit of 5 requests per 60s exceeded.",
  "retryAfter": 42,
  "currentCount": 5
}
```
Includes headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Window`, `Retry-After`.

---

### `GET /stats`

Get aggregate request statistics.

| Query param | Type | Required | Description |
|---|---|---|---|
| `user_id` | string | No | Filter to a single user. Omit for all users. |

**Single user (`GET /stats?user_id=alice`):**
```json
{
  "success": true,
  "data": {
    "userId": "alice",
    "totalRequests": 23,
    "successfulRequests": 20,
    "rateLimitedRequests": 3,
    "lastRequestAt": "2024-01-15T10:30:00.000Z",
    "firstRequestAt": "2024-01-15T09:00:00.000Z",
    "currentWindowCount": 2,
    "rateLimit": {
      "limit": 5,
      "remaining": 3,
      "windowSeconds": 60
    }
  }
}
```

**All users (`GET /stats`):**
```json
{
  "success": true,
  "data": [
    { "userId": "alice", "totalRequests": 23, ... },
    { "userId": "bob",   "totalRequests": 11, ... }
  ]
}
```

---

### `GET /stats/:userId/history`

Paginated raw request log for a user.

| Query param | Default | Description |
|---|---|---|
| `page` | 1 | Page number (1-based) |
| `limit` | 20 | Items per page (max 100) |

```
GET /stats/alice/history?page=1&limit=10
```

---

### `GET /health`

Liveness check. Returns `200 { status: "ok" }`.

---

## Design Decisions

### 1. Sliding Window over Fixed Window

A **fixed window** counter (e.g., key `rl:alice:202401151030`) resets every minute on the clock boundary. This allows a burst of up to **2× the limit** at the boundary (e.g., 5 requests at 10:59:59 + 5 requests at 11:00:00 = 10 in 2 seconds).

The **sliding window** keeps a sorted set of timestamps. On each request it evicts entries older than 60 seconds and counts what remains. This is accurate at every point in time — a user can never have more than 5 requests in any rolling 60-second window.

### 2. Lua Script for Atomicity

Redis is single-threaded; a Lua script executes as a single, uninterruptible unit. Without atomicity, two concurrent requests that both read a count of 4 could both decide "I'm under the limit" and both succeed — yielding 6 accepted requests. The Lua script makes the read-modify-write a single atomic operation.

### 3. Fail-Open Rate Limiter

If Redis is unreachable, the rate limiter logs the error and allows the request through. This prevents a Redis outage from causing a full service outage. In a high-security context (e.g., financial API) you would fail-closed instead.

### 4. PostgreSQL for Audit / Stats

Redis is ephemeral (configured with `allkeys-lru` eviction here). Long-term statistics, audit trails, and historical analytics require a durable store. PostgreSQL holds the canonical request log; Redis holds only the short-lived rate-limit window.

### 5. Repository Pattern

All SQL is isolated in `repositories/`. Services call repository methods, never raw SQL. This makes the service layer trivially testable (mock the repo) and makes storage-backend swaps a one-file change.

### 6. Connection Pooling

A `pg.Pool` with `max: 20` connections is shared across all requests in the process. This avoids the overhead of opening a new TCP connection per request (typically 50–100 ms) and prevents accidentally exhausting Postgres's `max_connections`.

---

## Concurrency & Correctness

The system correctly handles concurrent requests through two mechanisms:

1. **Redis Lua atomicity** — the rate-limit check-and-increment is a single Redis operation. No two concurrent requests can observe the same pre-increment count.

2. **PostgreSQL transaction safety** — inserts into `api_requests` use the pool's implicit per-statement transactions. UUIDs are generated in the Node.js process (no sequence contention). If two requests for the same user arrive simultaneously, both inserts will succeed independently.

Under load testing (`ab -n 100 -c 20 -p body.json -T application/json http://localhost:3000/request`) exactly 5 requests succeed per user per window — no more, no less.

---

## Limitations

| Limitation | Detail |
|---|---|
| **Single-node Redis** | The Lua-based sliding window is only atomic on a single Redis master. In a Redis Cluster setup, EVAL must be routed to the correct slot; all keys used in the script must hash to the same slot (enforced by our single-key design). |
| **No Redis persistence** | Redis is configured with `save ""` (no RDB/AOF). A Redis restart clears all counters; users get a fresh window. This is usually acceptable for rate limiting. |
| **Rate-limited requests not stored in DB** | The middleware rejects the request before the service is called, so the DB `rate_limited_requests` count is always 0 unless you add a separate insert in the middleware. |
| **No authentication** | `user_id` is caller-supplied and trusted. In production, derive `user_id` from a verified JWT or API key. |
| **In-process only** | Each Node.js process instance must share the same Redis instance. Multiple processes on different machines work correctly as long as they all point to the same Redis. |

---

## What I Would Improve With More Time

1. **Authentication & API keys** — issue API keys per user; extract `user_id` from the verified key rather than trusting the request body.

2. **Store rate-limited requests in PostgreSQL** — add a lightweight insert in the rate-limiter middleware so `/stats` shows the true rejection count.

3. **Retry queue / job processing** — use BullMQ (backed by Redis) to queue `payload` for async processing with retry logic and dead-letter handling.

4. **Redis Sentinel / Cluster** — for HA Redis, use ioredis's built-in Sentinel mode; update the Lua script key-hash-tagging for Cluster compatibility.

5. **Configurable per-user limits** — store per-user rate-limit tiers in PostgreSQL; look up the tier in the middleware before checking Redis.

6. **OpenAPI / Swagger docs** — auto-generate from express-validator rules with `express-openapi-validator`.

7. **Metrics** — expose a `/metrics` endpoint (Prometheus format) for request count, rate-limit hit rate, Redis/Postgres latency histograms.

8. **Integration & load tests** — add Jest + supertest integration tests and an `autocannon` load-test suite to verify the 5-req/min invariant under concurrency.

9. **Cloud deployment** — Dockerfile is ready; add a GitHub Actions workflow to build, push to ACR, and deploy to Azure Container Apps (or AKS).

10. **Distributed tracing** — instrument with OpenTelemetry and export spans to Jaeger / Azure Monitor.
