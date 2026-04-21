const { body, query, param } = require('express-validator');
const service = require('../services/requestService');
const logger = require('../utils/logger');

/**
 * Controller layer
 * ----------------
 * Responsible only for:
 *  - Defining express-validator rules (input contracts)
 *  - Extracting data from req
 *  - Delegating to the service layer
 *  - Serialising the HTTP response
 *
 * No business logic lives here.
 */

// ---------------------------------------------------------------------------
// Validation chains (consumed by the router)
// ---------------------------------------------------------------------------

const postRequestValidation = [
  body('user_id')
    .trim()
    .notEmpty().withMessage('user_id is required')
    .isString().withMessage('user_id must be a string')
    .isLength({ max: 128 }).withMessage('user_id must be ≤128 characters'),
  body('payload')
    .notEmpty().withMessage('payload is required')
    .isObject().withMessage('payload must be a JSON object'),
];

const getStatsValidation = [
  query('user_id')
    .optional()
    .trim()
    .isString().withMessage('user_id must be a string')
    .isLength({ max: 128 }).withMessage('user_id must be ≤128 characters'),
];

const getHistoryValidation = [
  param('userId')
    .trim()
    .notEmpty().withMessage('userId is required')
    .isString(),
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage('page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 }).withMessage('limit must be between 1 and 100'),
];

// ---------------------------------------------------------------------------
// Handler functions
// ---------------------------------------------------------------------------

/**
 * POST /request
 * Accepts { user_id, payload }, processes the request, returns the record.
 */
async function postRequest(req, res, next) {
  try {
    const { user_id: userId, payload } = req.body;
    const ipAddress = req.ip || req.socket?.remoteAddress;

    const result = await service.processRequest(userId, payload, ipAddress);

    return res.status(201).json({
      success: true,
      data: result,
    });
  } catch (err) {
    logger.error('postRequest handler error', { error: err.message });
    return next(err);
  }
}

/**
 * GET /stats
 * Returns per-user stats. If ?user_id= is provided, returns stats for that
 * user; otherwise returns an aggregate for all users.
 */
async function getStats(req, res, next) {
  try {
    const { user_id: userId } = req.query;
    const result = await service.getStats(userId);

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    logger.error('getStats handler error', { error: err.message });
    return next(err);
  }
}

/**
 * GET /stats/:userId/history
 * Paginated request history for a specific user.
 */
async function getRequestHistory(req, res, next) {
  try {
    const { userId } = req.params;
    const { page = 1, limit = 20 } = req.query;

    const result = await service.getRequestHistory(userId, page, limit);

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    logger.error('getRequestHistory handler error', { error: err.message });
    return next(err);
  }
}

/**
 * GET /health
 * Returns service liveness status.
 */
function healthCheck(req, res) {
  return res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
}

module.exports = {
  postRequest,
  getStats,
  getRequestHistory,
  healthCheck,
  postRequestValidation,
  getStatsValidation,
  getHistoryValidation,
};
