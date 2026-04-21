const { validationResult } = require('express-validator');

/**
 * Reads the result of express-validator chains and short-circuits with 422
 * if any field failed validation. Keeps controller code clean.
 */
function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(422).json({
      success: false,
      error: 'Validation failed',
      details: errors.array().map((e) => ({ field: e.path, message: e.msg })),
    });
  }
  return next();
}

module.exports = { validate };
