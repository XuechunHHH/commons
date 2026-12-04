import { describe, expect, it } from "vitest";
import {
  ClockError,
  compareHlc,
  formatHlc,
  HLC_MAX_COUNTER,
  HybridClock,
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

  it("refuses a remote clock too far ahead", () => {
    const clock = new HybridClock("ana", { wallClock: () => 0 });
    const remote = formatHlc({ ms: MAX_CLOCK_DRIFT_MS + 1, counter: 0, member: "bob" });
    expect(() => clock.observe(remote)).toThrow(ClockError);
  });

  it("refuses to overflow the counter", () => {
    const clock = new HybridClock("ana", { wallClock: () => 1 });
    clock.observe(formatHlc({ ms: 1, counter: HLC_MAX_COUNTER - 1, member: "bob" }));
    expect(() => clock.tick()).toThrow(ClockError);
  });
});
