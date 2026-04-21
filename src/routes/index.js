const { Router } = require('express');
const {
  postRequest,
  getStats,
  getRequestHistory,
  healthCheck,
  postRequestValidation,
  getStatsValidation,
  getHistoryValidation,
} = require('../controllers/requestController');
const { rateLimiter } = require('../middleware/rateLimiter');
const { validate } = require('../middleware/validate');

const router = Router();

/**
 * GET /health
 * No auth / rate limiting needed — used by load balancers and k8s probes.
 */
router.get('/health', healthCheck);

/**
 * POST /request
 * Flow: validate input → check rate limit → process & persist
 *
 * Rate limiting is applied AFTER validation so we don't consume a "token"
 * for a request that would fail validation anyway.
 */
router.post(
  '/request',
  postRequestValidation,
  validate,
  rateLimiter,
  postRequest,
);

/**
 * GET /stats
 * Returns aggregate statistics. Not rate-limited (read-only, cheap).
 * An optional ?user_id= query param filters to a single user.
 */
router.get(
  '/stats',
  getStatsValidation,
  validate,
  getStats,
);

/**
 * GET /stats/:userId/history
 * Paginated raw request history for a specific user.
 */
router.get(
  '/stats/:userId/history',
  getHistoryValidation,
  validate,
  getRequestHistory,
);

module.exports = router;
