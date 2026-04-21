const { v4: uuidv4 } = require('uuid');
const { redisClient } = require('../config/redis');
const { slidingWindowScript } = require('../utils/rateLimitScripts');
const logger = require('../utils/logger');

const WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10); // 1 minute
const MAX_REQUESTS = parseInt(process.env.RATE_LIMIT_MAX || '5', 10);

/**
 * Builds the Redis key for a given user.
 * Namespacing prevents collisions with other keys in the same Redis DB.
 */
const buildKey = (userId) => `rl:${userId}`;

/**
 * rateLimiter middleware
 *
 * Reads `user_id` from:
 *   - req.body.user_id  (POST /request)
 *   - req.query.user_id (GET  /stats?user_id=...)
 *
 * Returns 429 with Retry-After header when the limit is exceeded.
 *
 * Fail-open strategy: if Redis is unavailable, the request is allowed
 * and the error is logged. This prevents Redis downtime from taking down
 * the entire service. In high-security contexts this could be inverted
 * (fail-closed) — see DESIGN.md for the trade-off discussion.
 */
async function rateLimiter(req, res, next) {
  const userId = req.body?.user_id || req.query?.user_id;

  if (!userId) {
    return res.status(400).json({
      success: false,
      error: 'user_id is required',
    });
  }

  const key = buildKey(userId);
  const now = Date.now();
  const uniqueId = `${now}-${uuidv4()}`;

  try {
    const [allowed, count, retryAfterMs] = await redisClient.eval(
      slidingWindowScript,
      1,          // number of KEYS
      key,        // KEYS[1]
      now,        // ARGV[1]
      WINDOW_MS,  // ARGV[2]
      MAX_REQUESTS, // ARGV[3]
      uniqueId,   // ARGV[4]
    );

    // Expose rate limit headers (standard convention)
    res.set({
      'X-RateLimit-Limit': MAX_REQUESTS,
      'X-RateLimit-Remaining': Math.max(0, MAX_REQUESTS - count),
      'X-RateLimit-Window': `${WINDOW_MS / 1000}s`,
    });

    if (!allowed) {
      const retryAfterSec = Math.ceil(retryAfterMs / 1000);
      res.set('Retry-After', retryAfterSec);

      logger.warn('Rate limit exceeded', { userId, count, retryAfterSec });

      return res.status(429).json({
        success: false,
        error: 'Too Many Requests',
        message: `Rate limit of ${MAX_REQUESTS} requests per ${WINDOW_MS / 1000}s exceeded.`,
        retryAfter: retryAfterSec,
        currentCount: count,
      });
    }

    logger.debug('Rate limit check passed', { userId, count, remaining: MAX_REQUESTS - count });
    return next();
  } catch (err) {
    // Fail-open: log and continue rather than blocking the request
    logger.error('Rate limiter Redis error — failing open', { error: err.message, userId });
    return next();
  }
}

module.exports = { rateLimiter, WINDOW_MS, MAX_REQUESTS, buildKey };
