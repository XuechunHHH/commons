// Hours in the person's own time zone. Cutting time with `ms % hour` aligns
// hours to UTC, which in a zone 30 or 45 minutes off UTC puts every slider
// step at :30 or :45. These use the local clock, so steps fall on the hour.

/** The start of the local hour that holds `ms`. */
export function localHourStart(ms: number): number {
  const date = new Date(ms);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

/** The last millisecond of the local hour that holds `ms`, where the slider snaps. */
export function localHourEnd(ms: number, hourMs: number): number {
  return localHourStart(ms) + hourMs - 1;
}

/** The start of the local day that holds `ms`. */
export function localDayStart(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}
