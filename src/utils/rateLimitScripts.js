/**
 * Lua scripts for atomic Redis rate-limit operations.
 *
 * Why Lua?
 * --------
 * Redis is single-threaded, so a Lua script executes atomically — no other
 * command can interleave between the ZREMRANGEBYSCORE, ZCARD, and ZADD calls.
 * Without atomicity, two concurrent requests could both read a count of 4,
 * both conclude they are under the limit, and both succeed — causing 6 total
 * requests to be accepted instead of the allowed 5.
 *
 * Algorithm: Sliding Window with a Sorted Set
 * -------------------------------------------
 * Key  : `rl:{userId}`
 * Score: Unix timestamp in milliseconds (used as the "time axis")
 * Member: `{timestamp}-{random}` (unique to avoid collisions at same ms)
 *
 * On each call:
 *  1. ZREMRANGEBYSCORE — evict all entries older than (now - windowMs)
 *  2. ZCARD            — count requests still inside the window
 *  3. If count < limit → ZADD the new entry and EXPIRE the key
 *  4. Return [allowed (1/0), currentCount, retryAfterMs]
 *
 * Compared to a fixed-window counter:
 *  - A fixed window can allow up to 2× the limit at window boundaries.
 *  - A sliding window is accurate at every point in time.
 */
const slidingWindowScript = `
local key        = KEYS[1]
local now        = tonumber(ARGV[1])
local windowMs   = tonumber(ARGV[2])
local limit      = tonumber(ARGV[3])
local uniqueId   = ARGV[4]

-- 1. Remove entries that have fallen outside the current window
redis.call('ZREMRANGEBYSCORE', key, 0, now - windowMs)

-- 2. Count remaining entries
local count = redis.call('ZCARD', key)

if count < limit then
  -- 3. Record this request
  redis.call('ZADD', key, now, uniqueId)
  -- Keep the key alive a little longer than the window to allow clean-up
  redis.call('PEXPIRE', key, windowMs + 1000)
  -- Return: allowed=1, new count, retryAfter=0
  return {1, count + 1, 0}
else
  -- 4. Denied — calculate when the oldest entry will expire
  local oldest = tonumber(redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')[2])
  local retryAfter = (oldest + windowMs) - now
  -- Return: allowed=0, current count, retryAfterMs
  return {0, count, retryAfter}
end
`;

/**
 * Script to retrieve the current count without incrementing (for /stats).
 */
const getCurrentCountScript = `
local key      = KEYS[1]
local now      = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])

redis.call('ZREMRANGEBYSCORE', key, 0, now - windowMs)
return redis.call('ZCARD', key)
`;

module.exports = { slidingWindowScript, getCurrentCountScript };
