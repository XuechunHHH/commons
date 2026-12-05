// Small text helpers that summaries and the markdown files share.

/** Text on one line, with each run of whitespace as one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The UTC date of an epoch-millisecond time, as YYYY-MM-DD. Dates are UTC
 * on purpose, so every member's export of one project names files and
 * decisions alike, whatever their time zone.
 */
export function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
