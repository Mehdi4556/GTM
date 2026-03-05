/**
 * Token-bucket rate limiter for outbound API calls.
 * Each provider gets its own instance to avoid cross-provider throttling.
 */
class RateLimiter {
  /**
   * @param {number} requestsPerSecond - Max requests per second
   * @param {string} label             - Label for logging
   */
  constructor(requestsPerSecond, label = 'api') {
    this.tokens = requestsPerSecond;
    this.maxTokens = requestsPerSecond;
    this.refillRate = requestsPerSecond; // tokens added per second
    this.lastRefill = Date.now();
    this.label = label;
    this.queue = [];
    this.processing = false;
  }

  _refill() {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(
      this.maxTokens,
      this.tokens + elapsed * this.refillRate
    );
    this.lastRefill = now;
  }

  async _processQueue() {
    if (this.processing) return;
    this.processing = true;

    while (this.queue.length > 0) {
      this._refill();

      if (this.tokens >= 1) {
        this.tokens -= 1;
        const { resolve } = this.queue.shift();
        resolve();
      } else {
        const waitMs = ((1 - this.tokens) / this.refillRate) * 1000;
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    this.processing = false;
  }

  /**
   * Acquire a token before making a request. Awaits if throttled.
   */
  acquire() {
    return new Promise((resolve) => {
      this.queue.push({ resolve });
      this._processQueue();
    });
  }

  /**
   * Wrap an async function with rate limiting.
   * @param {() => Promise<any>} fn
   */
  async throttle(fn) {
    await this.acquire();
    return fn();
  }
}

// Per-provider singletons — tune these to each provider's documented limits
const limiters = {
  apollo: new RateLimiter(2, 'apollo'),    // Apollo: conservative 2 req/s
  hunter: new RateLimiter(1, 'hunter'),    // Hunter: 1 req/s on free tier
  clearbit: new RateLimiter(5, 'clearbit'), // Clearbit: 5 req/s
};

module.exports = { RateLimiter, limiters };
