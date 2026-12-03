// Per-socket rate limiting without timers. A timer would keep the Durable
// Object from hibernating; a token bucket needs only the time of the next
// message. Buckets live in memory: hibernation, which takes ten idle
// seconds, resets them, and an idle socket's bucket would be full by then.

export const PUBLISHER_BUCKET = Object.freeze({ capacity: 40, perSecond: 20, maxDropped: 200 });
export const VIEWER_BUCKET = Object.freeze({ capacity: 6, perSecond: 0.5, maxDropped: 30 });

export class TokenBucket {
  #capacity;
  #perSecond;
  #tokens;
  #lastMs;
  dropped = 0;

  constructor({ capacity, perSecond }, nowMs) {
    this.#capacity = capacity;
    this.#perSecond = perSecond;
    this.#tokens = capacity;
    this.#lastMs = nowMs;
  }

  /** True when a message may pass; counts the ones that may not. */
  take(nowMs) {
    const elapsed = Math.max(0, nowMs - this.#lastMs);
    this.#tokens = Math.min(this.#capacity, this.#tokens + (elapsed / 1000) * this.#perSecond);
    this.#lastMs = Math.max(this.#lastMs, nowMs);
    if (this.#tokens < 1) {
      this.dropped += 1;
      return false;
    }
    this.#tokens -= 1;
    return true;
  }
}
