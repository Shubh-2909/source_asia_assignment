const logger = require('../utils/logger');

/**
 * Centralised Express error handler.
 *
 * Must have 4 parameters — Express identifies error-handling middleware
 * by arity, so `err` must be the first argument even if eslint complains.
 *
 * Distinguishes:
 *  - Operational errors (predictable, safe to expose): validation, not-found, etc.
 *  - Programmer errors (unexpected): catch-all 500 with sanitised message in prod.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = err.status || err.statusCode || 500;
  const isOperational = status < 500;

  if (!isOperational) {
    logger.error('Unhandled error', {
      error: err.message,
      stack: err.stack,
      method: req.method,
      path: req.path,
    });
  }

  const body = {
    success: false,
    error: isOperational ? err.message : 'Internal Server Error',
    ...(process.env.NODE_ENV !== 'production' && !isOperational && { stack: err.stack }),
  };

  return res.status(status).json(body);
}

/**
 * 404 handler — placed after all routes.
 */
function notFound(req, res) {
  return res.status(404).json({
    success: false,
    error: `Cannot ${req.method} ${req.path}`,
  });
}

module.exports = { errorHandler, notFound };
