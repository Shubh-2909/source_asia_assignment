-- Migration 001 — initial schema
-- Run once against a fresh database.
-- Idempotent: uses IF NOT EXISTS / IF EXISTS guards throughout.

-- ---------------------------------------------------------------------------
-- api_requests table
-- ---------------------------------------------------------------------------
-- Stores every inbound request (both allowed and rate-limited).
-- Storing rate-limited requests too lets /stats return a "rejected" count
-- even though the middleware short-circuits before the service is called.
-- NOTE: The middleware currently only persists successful requests;
--       rate-limited ones are rejected before hitting the service.
--       To persist rate-limited attempts, add a separate DB call in the
--       rateLimiter middleware (see DESIGN.md §Improvements).

CREATE TABLE IF NOT EXISTS api_requests (
    id          UUID            PRIMARY KEY,
    user_id     VARCHAR(128)    NOT NULL,
    payload     JSONB           NOT NULL DEFAULT '{}',
    status      VARCHAR(20)     NOT NULL
                    CHECK (status IN ('success', 'rate_limited')),
    ip_address  VARCHAR(45),            -- supports IPv4 and IPv6
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------

-- Most queries filter/group by user_id.
CREATE INDEX IF NOT EXISTS idx_api_requests_user_id
    ON api_requests (user_id);

-- Sliding-window queries need ordered-by-time lookups per user.
CREATE INDEX IF NOT EXISTS idx_api_requests_user_created
    ON api_requests (user_id, created_at DESC);

-- BRIN index is lightweight and works well for append-only time-series data.
CREATE INDEX IF NOT EXISTS idx_api_requests_created_brin
    ON api_requests USING BRIN (created_at);

-- ---------------------------------------------------------------------------
-- Migrations tracking table (for future migrations)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     VARCHAR(20)  PRIMARY KEY,
    applied_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

INSERT INTO schema_migrations (version) VALUES ('001')
    ON CONFLICT (version) DO NOTHING;
