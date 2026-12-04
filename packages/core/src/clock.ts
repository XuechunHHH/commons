// Hybrid logical clock (Kulkarni et al., 2014): physical milliseconds, a
// counter that orders events within one millisecond, and the member id. The
// string form is `<ms, 15 digits>-<counter, 6 digits>-<member>`, so plain
// string comparison is clock order: the two numbers are fixed width, and the
// member id is compared only when both numbers are equal.

import { MEMBER_ID_PATTERN } from "./ids.js";

/** The width of the millisecond field. 15 digits reach past the year 30000. */
export const HLC_MS_DIGITS = 15;

/** The width of the counter field. */
export const HLC_COUNTER_DIGITS = 6;

/** The largest counter value the string form can hold. */
export const HLC_MAX_COUNTER = 10 ** HLC_COUNTER_DIGITS - 1;

/** How far ahead of the local clock a remote clock may be before `observe` refuses it. */
export const MAX_CLOCK_DRIFT_MS = 24 * 60 * 60 * 1000;

// The member id pattern without its ^ and $ anchors.
const MEMBER_ID_BODY = MEMBER_ID_PATTERN.source.slice(1, -1);

/** The pattern of an encoded clock value. */
export const HLC_PATTERN = new RegExp(
  `^(\\d{${HLC_MS_DIGITS}})-(\\d{${HLC_COUNTER_DIGITS}})-(${MEMBER_ID_BODY})$`,
);

/** A decoded clock value. */
export type Hlc = {
  ms: number;
  counter: number;
  member: string;
};

/** Thrown for a malformed clock value, or a remote clock too far in the future. */
export class ClockError extends Error {
  override readonly name = "ClockError";
}

/** Encodes a clock value as its sortable string. */
export function formatHlc(hlc: Hlc): string {
  if (!Number.isSafeInteger(hlc.ms) || hlc.ms < 0 || hlc.ms >= 10 ** HLC_MS_DIGITS) {
    throw new ClockError(`clock milliseconds out of range: ${hlc.ms}`);
  }
  if (!Number.isSafeInteger(hlc.counter) || hlc.counter < 0 || hlc.counter > HLC_MAX_COUNTER) {
    throw new ClockError(`clock counter out of range: ${hlc.counter}`);
  }
  if (!MEMBER_ID_PATTERN.test(hlc.member)) {
    throw new ClockError("clock member id is not a valid member id");
  }
  const ms = String(hlc.ms).padStart(HLC_MS_DIGITS, "0");
  const counter = String(hlc.counter).padStart(HLC_COUNTER_DIGITS, "0");
  return `${ms}-${counter}-${hlc.member}`;
}

/** Decodes a clock string. Throws ClockError if it is malformed. */
export function parseHlc(text: string): Hlc {
  const match = HLC_PATTERN.exec(text);
  if (match === null) {
    throw new ClockError("not a hybrid logical clock value");
  }
  const [, ms, counter, member] = match as unknown as [string, string, string, string];
  return { ms: Number(ms), counter: Number(counter), member };
}

/** Orders two clock strings: negative, zero, or positive. Equal to plain string order. */
export function compareHlc(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** One member's clock. Call `tick` for each local event and `observe` for each received one. */
export class HybridClock {
  readonly #member: string;
  readonly #wallClock: () => number;
  readonly #maxDriftMs: number;
  #ms = 0;
  #counter = 0;

  constructor(member: string, options: { wallClock?: () => number; maxDriftMs?: number } = {}) {
    if (!MEMBER_ID_PATTERN.test(member)) {
      throw new ClockError("clock member id is not a valid member id");
    }
    this.#member = member;
    this.#wallClock = options.wallClock ?? Date.now;
    this.#maxDriftMs = options.maxDriftMs ?? MAX_CLOCK_DRIFT_MS;
  }

  /** The clock value for a new local event, later than every value this clock has seen. */
  tick(): string {
    const physical = this.#wallClock();
    if (physical > this.#ms) {
      this.#ms = physical;
      this.#counter = 0;
    } else {
      this.#counter = this.#next(this.#counter);
    }
    return this.#format();
  }

  /** Moves this clock past a received clock value, so later local events sort after it. */
  observe(remote: string): void {
    const other = parseHlc(remote);
    const physical = this.#wallClock();
    if (other.ms > physical + this.#maxDriftMs) {
      throw new ClockError(
        `remote clock is ${other.ms - physical} ms ahead, more than the ${this.#maxDriftMs} ms allowed`,
      );
    }
    const ms = Math.max(this.#ms, other.ms, physical);
    if (ms === this.#ms && ms === other.ms) {
      this.#counter = this.#next(Math.max(this.#counter, other.counter));
    } else if (ms === this.#ms) {
      this.#counter = this.#next(this.#counter);
    } else if (ms === other.ms) {
      this.#counter = this.#next(other.counter);
    } else {
      this.#counter = 0;
    }
    this.#ms = ms;
  }

  #next(counter: number): number {
    if (counter >= HLC_MAX_COUNTER) {
      throw new ClockError("clock counter overflow within one millisecond");
    }
    return counter + 1;
  }

  #format(): string {
    return formatHlc({ ms: this.#ms, counter: this.#counter, member: this.#member });
  }
}
