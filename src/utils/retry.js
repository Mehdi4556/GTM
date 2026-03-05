const logger = require('./logger');

/**
 * Exponential backoff delay: baseDelay * 2^attempt + jitter
 */
function calcDelay(attempt, baseDelay) {
  const exponential = baseDelay * Math.pow(2, attempt);
  const jitter = Math.random() * baseDelay;
  return Math.min(exponential + jitter, 30_000); // cap at 30s
}

/**
 * Retry a function with exponential backoff.
 *
 * @param {() => Promise<any>} fn         - Async function to retry
 * @param {object}             opts
 * @param {number}             opts.maxAttempts  - Max total attempts (default 3)
 * @param {number}             opts.baseDelay    - Base delay in ms (default 1000)
 * @param {(err) => boolean}   opts.shouldRetry  - Optional predicate; return false to abort early
 * @param {string}             opts.label        - Label for logging
 */
async function withRetry(fn, opts = {}) {
  const {
    maxAttempts = parseInt(process.env.RETRY_MAX_ATTEMPTS || '3', 10),
    baseDelay = parseInt(process.env.RETRY_BASE_DELAY_MS || '1000', 10),
    shouldRetry = () => true,
    label = 'operation',
  } = opts;

  let lastError;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;

      const isLast = attempt === maxAttempts - 1;
      const retryable = shouldRetry(err);

      if (isLast || !retryable) {
        logger.warn(`[retry] ${label} failed permanently after ${attempt + 1} attempt(s)`, {
          error: err.message,
          attempt: attempt + 1,
          maxAttempts,
        });
        throw err;
      }

      const delay = calcDelay(attempt, baseDelay);
      logger.warn(`[retry] ${label} failed, retrying in ${Math.round(delay)}ms`, {
        error: err.message,
        attempt: attempt + 1,
        maxAttempts,
        nextDelayMs: Math.round(delay),
      });

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

/**
 * Returns true for transient HTTP errors worth retrying (5xx, network, timeout).
 */
function isTransientError(err) {
  if (!err.response) return true; // network/timeout error
  const status = err.response?.status;
  return status === 429 || (status >= 500 && status < 600);
}

module.exports = { withRetry, isTransientError };
