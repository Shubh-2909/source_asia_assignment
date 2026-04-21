const { createLogger, format, transports } = require('winston');

const { combine, timestamp, errors, json, colorize, simple } = format;

const isProduction = process.env.NODE_ENV === 'production';

/**
 * Structured logger using Winston.
 *
 * - Development: human-readable colorised output
 * - Production: JSON lines (parseable by log aggregators like Datadog / CloudWatch)
 */
const logger = createLogger({
  level: process.env.LOG_LEVEL || (isProduction ? 'info' : 'debug'),
  format: combine(
    timestamp({ format: 'YYYY-MM-DDTHH:mm:ss.sssZ' }),
    errors({ stack: true }),
    isProduction ? json() : combine(colorize(), simple()),
  ),
  transports: [new transports.Console()],
  exitOnError: false,
});

module.exports = logger;
