const Redis = require('ioredis');
const logger = require('../utils/logger');

/**
 * Redis client (ioredis).
 *
 * ioredis is preferred over the official `redis` package because it:
 *  - Has built-in auto-reconnect with exponential back-off
 *  - Supports Lua script caching (EVALSHA) out of the box
 *  - Provides a clean promise-based API
 */
const redisClient = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  password: process.env.REDIS_PASSWORD || undefined,
  db: parseInt(process.env.REDIS_DB || '0', 10),
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  retryStrategy(times) {
    const delay = Math.min(times * 100, 3000);
    logger.warn(`Redis retry attempt ${times}, waiting ${delay}ms`);
    return delay;
  },
  reconnectOnError(err) {
    const targetErrors = ['READONLY', 'ECONNRESET', 'ECONNREFUSED'];
    return targetErrors.some((e) => err.message.includes(e));
  },
});

redisClient.on('connect', () => logger.info('Redis client connected'));
redisClient.on('ready', () => logger.info('Redis client ready'));
redisClient.on('error', (err) => logger.error('Redis client error', { error: err.message }));
redisClient.on('close', () => logger.warn('Redis connection closed'));
redisClient.on('reconnecting', (ms) => logger.warn(`Redis reconnecting in ${ms}ms`));

/**
 * Ping Redis to verify connectivity on startup.
 */
async function connectRedis() {
  const result = await redisClient.ping();
  if (result !== 'PONG') throw new Error('Redis PING failed');
  logger.info('Redis connectivity verified');
}

/**
 * Graceful shutdown.
 */
async function disconnectRedis() {
  await redisClient.quit();
  logger.info('Redis client disconnected');
}

module.exports = { redisClient, connectRedis, disconnectRedis };
