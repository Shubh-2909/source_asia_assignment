const { v4: uuidv4 } = require('uuid');
const repo = require('../repositories/requestRepository');
const { redisClient } = require('../config/redis');
const { getCurrentCountScript } = require('../utils/rateLimitScripts');
const { buildKey, WINDOW_MS, MAX_REQUESTS } = require('../middleware/rateLimiter');
const logger = require('../utils/logger');

/**
 * Service Layer
 * -------------
 * Contains all business logic. Controllers delegate to this layer and
 * remain thin (they only handle HTTP concerns: parsing, serialising, status codes).
 *
 * By keeping business logic here we can:
 *  - Unit-test it without spinning up an HTTP server
 *  - Reuse it in queue workers, cron jobs, CLI scripts, etc.
 */

/**
 * Process an inbound API request:
 *  1. Persist the record with status = 'success' (rate limiting already
 *     passed at the middleware layer by the time we reach here).
 *  2. Return the persisted record plus current rate-limit metadata.
 *
 * @param {string} userId
 * @param {object} payload - Arbitrary caller-supplied JSON
 * @param {string} ipAddress - Source IP (for audit logging)
 * @returns {Promise<object>}
 */
async function processRequest(userId, payload, ipAddress) {
  const id = uuidv4();

  const record = await repo.createRequest({
    id,
    userId,
    payload,
    status: 'success',
    ipAddress,
  });

  // Read current window count from Redis to include in the response
  const currentCount = await getWindowCount(userId);

  logger.info('Request processed', { id, userId });

  return {
    id: record.id,
    userId: record.user_id,
    payload: record.payload,
    status: record.status,
    createdAt: record.created_at,
    rateLimit: {
      limit: MAX_REQUESTS,
      remaining: Math.max(0, MAX_REQUESTS - currentCount),
      windowSeconds: WINDOW_MS / 1000,
    },
  };
}

/**
 * Retrieve aggregate statistics.
 *
 * If userId is provided → single-user stats + Redis window count.
 * If userId is omitted  → all-user aggregate (Redis count not added per user
 *                          to keep the query fast; can be added if needed).
 *
 * @param {string|undefined} userId
 * @returns {Promise<object>}
 */
async function getStats(userId) {
  if (userId) {
    const [dbStats, windowCount] = await Promise.all([
      repo.getStatsByUser(userId),
      getWindowCount(userId),
    ]);

    if (!dbStats) {
      return {
        userId,
        totalRequests: 0,
        successfulRequests: 0,
        rateLimitedRequests: 0,
        lastRequestAt: null,
        firstRequestAt: null,
        currentWindowCount: windowCount,
        rateLimit: {
          limit: MAX_REQUESTS,
          remaining: Math.max(0, MAX_REQUESTS - windowCount),
          windowSeconds: WINDOW_MS / 1000,
        },
      };
    }

    return {
      userId: dbStats.user_id,
      totalRequests: parseInt(dbStats.total_requests, 10),
      successfulRequests: parseInt(dbStats.successful_requests, 10),
      rateLimitedRequests: parseInt(dbStats.rate_limited_requests, 10),
      lastRequestAt: dbStats.last_request_at,
      firstRequestAt: dbStats.first_request_at,
      currentWindowCount: windowCount,
      rateLimit: {
        limit: MAX_REQUESTS,
        remaining: Math.max(0, MAX_REQUESTS - windowCount),
        windowSeconds: WINDOW_MS / 1000,
      },
    };
  }

  // All-users summary
  const rows = await repo.getAllStats();
  return rows.map((row) => ({
    userId: row.user_id,
    totalRequests: parseInt(row.total_requests, 10),
    successfulRequests: parseInt(row.successful_requests, 10),
    rateLimitedRequests: parseInt(row.rate_limited_requests, 10),
    lastRequestAt: row.last_request_at,
    firstRequestAt: row.first_request_at,
  }));
}

/**
 * Get paginated request history for a user.
 *
 * @param {string} userId
 * @param {number} page  - 1-based page number
 * @param {number} limit - Items per page (max 100)
 */
async function getRequestHistory(userId, page = 1, limit = 20) {
  const safePage = Math.max(1, parseInt(page, 10));
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10)));
  const offset = (safePage - 1) * safeLimit;

  const [rows, total] = await Promise.all([
    repo.getRequestsByUser(userId, safeLimit, offset),
    repo.countRequestsByUser(userId),
  ]);

  return {
    data: rows,
    pagination: {
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Read the current sliding-window count from Redis without incrementing.
 * Falls back to 0 if Redis is unavailable.
 */
async function getWindowCount(userId) {
  try {
    const count = await redisClient.eval(
      getCurrentCountScript,
      1,
      buildKey(userId),
      Date.now(),
      WINDOW_MS,
    );
    return parseInt(count, 10) || 0;
  } catch (err) {
    logger.error('Failed to read window count from Redis', { error: err.message, userId });
    return 0;
  }
}

module.exports = { processRequest, getStats, getRequestHistory };
