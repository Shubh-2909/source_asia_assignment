const { Pool } = require('pg');
const logger = require('../utils/logger');

/**
 * PostgreSQL connection pool.
 *
 * Using a pool (not a single client) gives us:
 *  - Automatic connection reuse across concurrent requests
 *  - Configurable max connections to avoid overwhelming Postgres
 *  - Idle-timeout cleanup to release unused connections
 */
const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'ratelimit_db',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  max: parseInt(process.env.DB_POOL_MAX || '20', 10),
  idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000', 10),
  connectionTimeoutMillis: parseInt(process.env.DB_CONN_TIMEOUT || '5000', 10),
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

pool.on('connect', () => {
  logger.debug('New PostgreSQL client connected to pool');
});

pool.on('error', (err) => {
  logger.error('Unexpected error on idle PostgreSQL client', { error: err.message });
  // Do NOT call process.exit here — let the pool recover on the next request.
});

/**
 * Verify the pool can reach the database on startup.
 * Throws if the database is unreachable so the process fails fast.
 */
async function connectDB() {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    logger.info('PostgreSQL connection pool ready');
  } finally {
    client.release();
  }
}

/**
 * Gracefully drain the pool (used in shutdown hooks).
 */
async function disconnectDB() {
  await pool.end();
  logger.info('PostgreSQL pool closed');
}

module.exports = { pool, connectDB, disconnectDB };
