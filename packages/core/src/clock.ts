// Hybrid logical clock (Kulkarni et al., 2014): physical milliseconds, a
// counter that orders events within one millisecond, and the member id. The
// string form is `<ms, 15 digits>-<counter, 6 digits>-<member>`, so plain
// string comparison is clock order: the two numbers are fixed width, and the
// member id is compared only when both numbers are equal.

import { compareCodeUnits } from "./canonical.js";
import { MEMBER_ID_PATTERN } from "./ids.js";

// The width of the millisecond field. 15 digits reach past the year 30000.
const HLC_MS_DIGITS = 15;

// The width of the counter field.
const HLC_COUNTER_DIGITS = 6;

/** The largest counter value the string form can hold. */
export const HLC_MAX_COUNTER = 10 ** HLC_COUNTER_DIGITS - 1;

/**
 * How many counter values `observe` keeps free for local events. A remote
 * clock that would leave fewer is refused, so one received value cannot use
 * up the counter and block every local `tick` until the wall clock moves.
 */
export const HLC_COUNTER_HEADROOM = 1_000;

/**
 * How far ahead of the local clock a remote clock may be. `observe` refuses
 * a clock further ahead, and `isClockPlausible` uses it as its default.
 */
export const MAX_CLOCK_DRIFT_MS = 5 * 60 * 1000;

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

/** Thrown for a malformed clock value, or a remote clock the local clock refuses. */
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
  return compareCodeUnits(a, b);
}

/**
 * Whether a received clock value is at most `maxAheadMs` ahead of `now`
 * (epoch milliseconds). False for a malformed value. The sync layer (LLD-04)
 * calls this before it hands an event to the Projector, and holds back an
 * event that fails until local time catches up. The Projector never reads
 * local time, so its graph depends only on the events.
 */
export function isClockPlausible(
  hlc: string,
  now: number,
  maxAheadMs: number = MAX_CLOCK_DRIFT_MS,
): boolean {
  const match = HLC_PATTERN.exec(hlc);
  return match !== null && Number(match[1]) <= now + maxAheadMs;
}

/**
 * One member's clock. Call `tick` for each local event and `observe` for
 * each received one. After a restart, call `restore` with the last value
 * this member issued, so new values sort after it even if the wall clock
 * went back.
 */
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
      if (this.#counter >= HLC_MAX_COUNTER) {
        throw new ClockError("clock counter overflow within one millisecond");
      }
      this.#counter += 1;
    }
    return this.#format();
  }

  /**
   * Moves this clock past a received clock value, so later local events sort
   * after it. Refuses, and leaves the clock unchanged, if the value is more
   * than the drift allowance ahead of the wall clock, or would leave fewer
   * than HLC_COUNTER_HEADROOM counter values.
   */
  observe(remote: string): void {
    const other = parseHlc(remote);
    const physical = this.#wallClock();
    if (other.ms > physical + this.#maxDriftMs) {
      throw new ClockError(
        `remote clock is ${other.ms - physical} ms ahead, more than the ${this.#maxDriftMs} ms allowed`,
      );
    }
    const ms = Math.max(this.#ms, other.ms, physical);
    let counter = 0;
    if (ms === this.#ms && ms === other.ms) {
      counter = Math.max(this.#counter, other.counter) + 1;
    } else if (ms === this.#ms) {
      counter = this.#counter + 1;
    } else if (ms === other.ms) {
      counter = other.counter + 1;
    }
    if (counter > HLC_MAX_COUNTER - HLC_COUNTER_HEADROOM) {
      throw new ClockError("remote clock would use up the counter for this millisecond");
    }
    this.#ms = ms;
    this.#counter = counter;
  }

  /**
   * Starts this clock from the last value it issued before a restart. The
   * value must be this member's. The clock never moves backwards: a value
   * older than the current state changes nothing.
   */
  restore(lastHlc: string): void {
    const last = parseHlc(lastHlc);
    if (last.member !== this.#member) {
      throw new ClockError("a clock can only restore its own member's value");
    }
    if (last.ms > this.#ms || (last.ms === this.#ms && last.counter > this.#counter)) {
      this.#ms = last.ms;
      this.#counter = last.counter;
    }
  }

  #format(): string {
    return formatHlc({ ms: this.#ms, counter: this.#counter, member: this.#member });
  }
}
