// The hour and day helpers under real time zones, including a daylight
// saving change and a zone 30 minutes off the hour. Node reads TZ when a Date
// is formatted, so each case sets it and restores it.

import { afterEach, describe, expect, it } from "vitest";
import { localDayBefore, localHourEnd, localHourStart } from "./time";

const HOUR = 60 * 60 * 1000;
const original = process.env.TZ;

afterEach(() => {
  process.env.TZ = original;
});

describe("local hours", () => {
  it("cut the repeated hour when clocks fall back into two hours", () => {
    process.env.TZ = "America/Los_Angeles";
    // Nov 1 2026, 01:30 PST, the second 1 AM: 09:30Z.
    const ms = Date.UTC(2026, 10, 1, 9, 30);
    expect(localHourStart(ms, HOUR)).toBe(Date.UTC(2026, 10, 1, 9));
    expect(localHourEnd(ms, HOUR)).toBeGreaterThan(ms);
    // The first 1 AM (PDT) is its own hour, an hour earlier.
    expect(localHourStart(ms - HOUR, HOUR)).toBe(Date.UTC(2026, 10, 1, 8));
  });

  it("fall on the hour in a zone 30 minutes off UTC", () => {
    process.env.TZ = "Asia/Kolkata";
    const ms = Date.UTC(2026, 11, 3, 10, 50); // 4:20 PM IST
    expect(new Date(localHourStart(ms, HOUR)).getMinutes()).toBe(0);
    expect(localHourStart(ms, HOUR)).toBe(Date.UTC(2026, 11, 3, 10, 30));
  });
});

describe("the day before", () => {
  it("is the calendar day, even across a clock change", () => {
    process.env.TZ = "America/Los_Angeles";
    // Nov 2 2026, noon PST; the day before (Nov 1) was 25 hours long.
    const before = new Date(localDayBefore(Date.UTC(2026, 10, 2, 20)));
    expect([before.getDate(), before.getHours(), before.getMinutes()]).toEqual([1, 0, 0]);
  });
});
