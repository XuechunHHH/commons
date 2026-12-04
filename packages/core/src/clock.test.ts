import { describe, expect, it } from "vitest";
import {
  ClockError,
  compareHlc,
  formatHlc,
  HLC_COUNTER_HEADROOM,
  HLC_MAX_COUNTER,
  HybridClock,
  isClockPlausible,
  MAX_CLOCK_DRIFT_MS,
  parseHlc,
} from "./clock.js";

describe("formatHlc and parseHlc", () => {
  it("round-trip a clock value", () => {
    const hlc = { ms: 1_733_270_400_000, counter: 7, member: "ana" };
    const text = formatHlc(hlc);
    expect(text).toBe("001733270400000-000007-ana");
    expect(parseHlc(text)).toEqual(hlc);
  });

  it("make string order equal clock order", () => {
    const values = [
      { ms: 2, counter: 0, member: "a" },
      { ms: 1, counter: 10, member: "zz" },
      { ms: 1, counter: 9, member: "zz" },
      { ms: 10, counter: 0, member: "a" },
      { ms: 1, counter: 9, member: "a" },
      { ms: 1, counter: 9, member: "ab" },
    ];
    const byClock = [...values].sort(
      (x, y) => x.ms - y.ms || x.counter - y.counter || (x.member < y.member ? -1 : 1),
    );
    const byString = values.map(formatHlc).sort(compareHlc);
    expect(byString).toEqual(byClock.map(formatHlc));
  });

  it.each([
    ["a negative time", { ms: -1, counter: 0, member: "a" }],
    ["a fractional time", { ms: 1.5, counter: 0, member: "a" }],
    ["a counter too large", { ms: 1, counter: HLC_MAX_COUNTER + 1, member: "a" }],
    ["a member id with a space", { ms: 1, counter: 0, member: "a b" }],
  ])("refuse %s", (_name, hlc) => {
    expect(() => formatHlc(hlc)).toThrow(ClockError);
  });

  it("refuses a malformed clock string", () => {
    expect(() => parseHlc("1-2-ana")).toThrow(ClockError);
  });
});

describe("isClockPlausible", () => {
  const now = 1_000_000;

  it("accepts a clock up to five minutes ahead by default", () => {
    expect(MAX_CLOCK_DRIFT_MS).toBe(5 * 60 * 1000);
    const atLimit = formatHlc({ ms: now + MAX_CLOCK_DRIFT_MS, counter: 0, member: "bob" });
    const beyond = formatHlc({ ms: now + MAX_CLOCK_DRIFT_MS + 1, counter: 0, member: "bob" });
    expect(isClockPlausible(atLimit, now)).toBe(true);
    expect(isClockPlausible(beyond, now)).toBe(false);
  });

  it("accepts any clock in the past, takes another allowance, and refuses a malformed value", () => {
    expect(isClockPlausible(formatHlc({ ms: 0, counter: 0, member: "bob" }), now)).toBe(true);
    expect(isClockPlausible(formatHlc({ ms: now + 10, counter: 0, member: "bob" }), now, 5)).toBe(
      false,
    );
    expect(isClockPlausible("now", now)).toBe(false);
  });
});

describe("HybridClock", () => {
  it("follows the wall clock when it moves forward", () => {
    let now = 100;
    const clock = new HybridClock("ana", { wallClock: () => now });
    expect(parseHlc(clock.tick())).toEqual({ ms: 100, counter: 0, member: "ana" });
    now = 105;
    expect(parseHlc(clock.tick())).toEqual({ ms: 105, counter: 0, member: "ana" });
  });

  it("counts up when the wall clock stalls or goes back", () => {
    let now = 100;
    const clock = new HybridClock("ana", { wallClock: () => now });
    const first = clock.tick();
    const second = clock.tick();
    now = 50;
    const third = clock.tick();
    expect([first, second, third].map((value) => parseHlc(value).counter)).toEqual([0, 1, 2]);
    expect(compareHlc(first, second)).toBeLessThan(0);
    expect(compareHlc(second, third)).toBeLessThan(0);
  });

  it("sorts a local event after a received one from a faster clock", () => {
    const clock = new HybridClock("ana", { wallClock: () => 100 });
    const remote = formatHlc({ ms: 500, counter: 3, member: "bob" });
    clock.observe(remote);
    const next = clock.tick();
    expect(parseHlc(next)).toEqual({ ms: 500, counter: 5, member: "ana" });
    expect(compareHlc(remote, next)).toBeLessThan(0);
  });

  it("refuses a remote clock more than the drift allowance ahead", () => {
    const clock = new HybridClock("ana", { wallClock: () => 0 });
    const remote = formatHlc({ ms: MAX_CLOCK_DRIFT_MS + 1, counter: 0, member: "bob" });
    expect(() => clock.observe(remote)).toThrow(ClockError);
  });

  it("refuses a remote clock that would use up the counter, and stays usable", () => {
    const clock = new HybridClock("ana", { wallClock: () => 1 });
    const greedy = formatHlc({ ms: 1, counter: HLC_MAX_COUNTER - 1, member: "bob" });
    expect(() => clock.observe(greedy)).toThrow(ClockError);
    expect(parseHlc(clock.tick())).toEqual({ ms: 1, counter: 0, member: "ana" });

    const allowed = HLC_MAX_COUNTER - HLC_COUNTER_HEADROOM - 1;
    clock.observe(formatHlc({ ms: 1, counter: allowed, member: "bob" }));
    expect(parseHlc(clock.tick()).counter).toBe(allowed + 2);
  });

  it("refuses to overflow the counter within one millisecond", () => {
    const clock = new HybridClock("ana", { wallClock: () => 1 });
    clock.restore(formatHlc({ ms: 1, counter: HLC_MAX_COUNTER, member: "ana" }));
    expect(() => clock.tick()).toThrow(ClockError);
  });

  it("restores its last value, so a wall clock that went back still sorts later", () => {
    const clock = new HybridClock("ana", { wallClock: () => 100 });
    const last = formatHlc({ ms: 900, counter: 4, member: "ana" });
    clock.restore(last);
    clock.restore(formatHlc({ ms: 800, counter: 0, member: "ana" }));
    const next = clock.tick();
    expect(parseHlc(next)).toEqual({ ms: 900, counter: 5, member: "ana" });
    expect(() => clock.restore(formatHlc({ ms: 1, counter: 0, member: "bob" }))).toThrow(
      ClockError,
    );
  });
});
