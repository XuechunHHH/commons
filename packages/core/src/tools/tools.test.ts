// L1 tests of the shared agent-tool helpers.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MAX_CLAIM_MS } from "../events.js";
import {
  argumentName,
  findSecret,
  parseTime,
  parseUntil,
  showDate,
  showTime,
  TimeArgumentError,
  TOOL_ARGUMENTS,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
} from "./index.js";

const NOW = Date.UTC(2026, 11, 4, 12, 0);

describe("agent tool helpers", () => {
  it("names, describes, and shapes every tool", () => {
    expect(Object.keys(TOOL_ARGUMENTS)).toEqual([...TOOL_NAMES]);
    expect(Object.keys(TOOL_DESCRIPTIONS)).toEqual([...TOOL_NAMES]);
    const remember = z.object(TOOL_ARGUMENTS.remember);
    expect(
      remember.safeParse({ text: "x", source: { kind: "url", ref: "https://a" } }).success,
    ).toBe(true);
    expect(remember.safeParse({ text: "x" }).success).toBe(false);
  });

  it("reads durations and times, and refuses the past or more than 7 days", () => {
    expect(parseUntil("2h", NOW)).toBe(NOW + 7_200_000);
    expect(parseUntil("90 minutes", NOW)).toBe(NOW + 5_400_000);
    expect(parseUntil("2026-12-05T00:00:00Z", NOW)).toBe(Date.UTC(2026, 11, 5));
    expect(() => parseUntil(NOW - 1, NOW)).toThrow('"until" must be in the future.');
    expect(() => parseUntil(NOW + MAX_CLAIM_MS + 1, NOW)).toThrow("at most 7 days");
    expect(() => parseUntil("soon", NOW)).toThrow(TimeArgumentError);
    expect(() => parseTime("not a time", "as_of")).toThrow('"as_of" must be an ISO 8601 time');
    expect(showTime(NOW)).toBe("2026-12-04 12:00 UTC");
    expect(showDate(NOW)).toBe("2026-12-04");
  });

  it("finds known key shapes and never returns the secret", () => {
    expect(findSecret(`key sk-ant-${"a".repeat(30)}`)).toBe("an Anthropic API key");
    expect(findSecret("https://user:pass@example.com")).toBe("a password in a URL");
    expect(findSecret("nothing secret here")).toBeUndefined();
  });

  it("maps core's event paths to tool arguments", () => {
    expect(argumentName("body.basedOn.0")).toBe("based_on.0");
    expect(argumentName("body.sources.0.ref")).toBe("source.0.ref");
    expect(argumentName("")).toBe("(event)");
    expect(argumentName("hlc")).toBe("hlc");
  });
});
