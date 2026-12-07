// Hours and days in the person's own time zone. Cutting time with
// `ms % hour` aligns hours to UTC, which in a zone 30 or 45 minutes off UTC
// puts every slider step at :30 or :45. These use the local clock instead.
//
// Daylight saving time: each hour is cut with the offset in force at that
// instant, so the repeated hour when clocks fall back is two separate hours,
// and days are counted on the calendar, so a day can be 23 or 25 hours long.

const MINUTE_MS = 60_000;

// ms east of UTC at the instant `ms`.
function offsetAt(ms: number): number {
  return -new Date(ms).getTimezoneOffset() * MINUTE_MS;
}

/** The start of the local hour that holds `ms`. */
export function localHourStart(ms: number, hourMs: number): number {
  const local = ms + offsetAt(ms);
  return ms - (((local % hourMs) + hourMs) % hourMs);
}

/** The last millisecond of the local hour that holds `ms`, where the slider snaps. */
export function localHourEnd(ms: number, hourMs: number): number {
  return localHourStart(ms, hourMs) + hourMs - 1;
}

/** The start of the local day that holds `ms`. */
export function localDayStart(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** The start of the local day before the one that holds `ms`, by the calendar. */
export function localDayBefore(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1).getTime();
}
