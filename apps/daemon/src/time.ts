// Parsing and showing times in tool arguments and results.

/** The longest claim Commons makes, matching the limit LLD-02's follow-up adds to core. */
export const MAX_CLAIM_MS = 7 * 24 * 60 * 60 * 1000;

const DURATION_PATTERN = /^(\d+)\s*(m|min|minutes?|h|hours?|d|days?)$/i;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Thrown for a time argument that cannot be read. The message says what is accepted. */
export class TimeArgumentError extends Error {
  override readonly name = "TimeArgumentError";
}

/** Reads an ISO 8601 time or epoch milliseconds. */
export function parseTime(value: string | number, argument: string): number {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new TimeArgumentError(
      `"${argument}" must be an ISO 8601 time such as "2026-12-04T15:00:00Z", or epoch milliseconds.`,
    );
  }
  return ms;
}

/** Reads a claim's end: an ISO 8601 time, epoch milliseconds, or a duration such as "2h". */
export function parseUntil(value: string | number, now: number): number {
  const duration = typeof value === "string" ? DURATION_PATTERN.exec(value.trim()) : null;
  let until: number;
  if (duration !== null) {
    const unit = (duration[2] ?? "m").charAt(0).toLowerCase();
    until = now + Number(duration[1]) * (UNIT_MS[unit] ?? 0);
  } else {
    try {
      until = parseTime(value, "until");
    } catch {
      throw new TimeArgumentError(
        '"until" must be a duration such as "90m", "2h", or "1d", or an ISO 8601 time.',
      );
    }
  }
  if (until <= now) {
    throw new TimeArgumentError('"until" must be in the future.');
  }
  if (until - now > MAX_CLAIM_MS) {
    throw new TimeArgumentError(
      '"until" can be at most 7 days ahead. Claim again later to extend.',
    );
  }
  return until;
}

/** A time as `2026-12-04 15:00 UTC`. */
export function showTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** A date as `2026-12-04`. */
export function showDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
