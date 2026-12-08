// The relay's limits, and the token bucket that enforces its rates.

import { BUCKETS_PER_AUTHOR, MAX_BUCKETS, MAX_ENVELOPE_LENGTH } from "@commons/core/sync";

export interface RelayLimits {
  /** The largest envelope, as JSON text. */
  readonly maxEnvelopeLength: number;
  /** Bytes one project may store: envelopes, key records, and bundles. */
  readonly maxProjectBytes: number;
  /** Messages one connection may send: a burst, then a steady rate per second. */
  readonly connectionBurst: number;
  readonly connectionPerSecond: number;
  /** Envelopes the relay sends one connection in answer to `want`: a burst, then a rate. */
  readonly servedBurst: number;
  readonly servedPerSecond: number;
  /** Envelopes one project may accept, from all its connections together. */
  readonly projectBurst: number;
  readonly projectPerSecond: number;
  /** Refused messages a connection may send before the relay closes it. */
  readonly maxStrikes: number;
  /** Distinct authors one project may store envelopes for, so a `need` never exceeds MAX_BUCKETS. */
  readonly maxAuthorsPerProject: number;
  /** Joined connections per project. */
  readonly maxConnectionsPerProject: number;
  /**
   * Connections per project that have not sent a valid hello yet. The oldest
   * is closed first. Each may have the share before hello divided by this
   * waiting, so keep that part above the largest hello, about 400,000
   * characters for a project at the author cap.
   */
  readonly maxUnjoinedPerProject: number;
  /** Messages one connection may have waiting in the project's queue. */
  readonly maxQueuedPerSession: number;
  /** Text all connections of a project may have waiting, in UTF-16 code units. */
  readonly maxQueuedLength: number;
  /** How long a connection may stay open without a valid `hello`, in ms. */
  readonly helloTimeoutMs: number;
  /** A project with no activity for this long is deleted, in ms. */
  readonly idleExpiryMs: number;
  /** The relay records activity at most this often, in ms, to keep writes low. */
  readonly touchEveryMs: number;
}

/** 30 days, in ms. */
export const IDLE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

/** The free relay's limits (LLD-04): 64 KB per envelope, 50 MB per project. */
export const DEFAULT_LIMITS: RelayLimits = {
  maxEnvelopeLength: MAX_ENVELOPE_LENGTH,
  maxProjectBytes: 50 * 1024 * 1024,
  connectionBurst: 200,
  connectionPerSecond: 50,
  servedBurst: 2_000,
  servedPerSecond: 200,
  projectBurst: 2_000,
  projectPerSecond: 200,
  maxStrikes: 50,
  maxAuthorsPerProject: MAX_BUCKETS / BUCKETS_PER_AUTHOR,
  maxConnectionsPerProject: 64,
  maxUnjoinedPerProject: 4,
  maxQueuedPerSession: 1_024,
  maxQueuedLength: 4 * 1024 * 1024,
  helloTimeoutMs: 10_000,
  idleExpiryMs: IDLE_EXPIRY_MS,
  touchEveryMs: 60 * 60 * 1000,
};

/** A token bucket: `burst` tokens, refilled at `perSecond`. */
export class TokenBucket {
  #tokens: number;
  #last: number;

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
    now: number,
  ) {
    this.#tokens = burst;
    this.#last = now;
  }

  /**
   * Adds `tokens` once, even beyond the burst. The relay grants a joining
   * device enough for the catch-up its own `need` asks for.
   */
  credit(tokens: number): void {
    this.#tokens += tokens;
  }

  /** Takes `cost` tokens if there are that many. */
  take(cost: number, now: number): boolean {
    const elapsed = Math.max(0, now - this.#last) / 1000;
    // Refill up to the burst, but never take away a credit above it.
    this.#tokens = Math.max(
      this.#tokens,
      Math.min(this.burst, this.#tokens + elapsed * this.perSecond),
    );
    this.#last = now;
    if (this.#tokens < cost) {
      return false;
    }
    this.#tokens -= cost;
    return true;
  }

  /** How long until `cost` tokens are there, in ms, as of the last `take`. */
  waitFor(cost: number): number {
    const missing = Math.max(0, Math.min(cost, this.burst) - this.#tokens);
    return this.perSecond > 0 ? Math.ceil((missing / this.perSecond) * 1000) : 60_000;
  }
}
