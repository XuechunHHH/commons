// The relay's limits, and the token bucket that enforces its rates.

import { MAX_ENVELOPE_LENGTH } from "@commons/core/sync";

export interface RelayLimits {
  /** The largest envelope, as JSON text. */
  readonly maxEnvelopeLength: number;
  /** Bytes one project may store: envelopes, key records, and bundles. */
  readonly maxProjectBytes: number;
  /** Messages one connection may send: a burst, then a steady rate per second. */
  readonly connectionBurst: number;
  readonly connectionPerSecond: number;
  /** Envelopes one project may accept, from all its connections together. */
  readonly projectBurst: number;
  readonly projectPerSecond: number;
  /** Refused messages a connection may send before the relay closes it. */
  readonly maxStrikes: number;
  /** Open connections per project, joined or not. */
  readonly maxConnectionsPerProject: number;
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
  projectBurst: 2_000,
  projectPerSecond: 200,
  maxStrikes: 50,
  maxConnectionsPerProject: 64,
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

  /** Takes `cost` tokens if there are that many. */
  take(cost: number, now: number): boolean {
    const elapsed = Math.max(0, now - this.#last) / 1000;
    this.#tokens = Math.min(this.burst, this.#tokens + elapsed * this.perSecond);
    this.#last = now;
    if (this.#tokens < cost) {
      return false;
    }
    this.#tokens -= cost;
    return true;
  }
}
