// L1 tests of the shared agent-tool helpers.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MAX_CLAIM_MS } from "../events.js";
import { makeEvent } from "../test-support.js";
import {
  argumentName,
  choiceWords,
  describeEvent,
  findSecret,
  parseTime,
  parseUntil,
  queryWords,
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

describe("queryWords and choiceWords", () => {
  it("split a query into words, and fall back to the whole text when it has none", () => {
    expect(queryWords("Postgres, invoices! postgres")).toEqual(["postgres", "invoices"]);
    expect(choiceWords("Postgres invoices")).toEqual(["postgres", "invoices"]);
    expect(choiceWords("C")).toEqual(["c"]);
  });
});

describe("describeEvent", () => {
  it("names a replaced decision by its choice, cut short, or by a short ID", () => {
    const old = "a".repeat(64);
    const long = "b".repeat(64);
    const unknown = "c".repeat(64);
    const choices = new Map([
      [old, "Render PDFs ourselves"],
      [long, "Email every invoice as HTML with a plain text part and no PDF at all"],
    ]);
    const event = makeEvent("DecisionMade", {
      choice: "Use Stripe invoices",
      reason: "r",
      supersedes: [old, long, unknown],
    });
    expect(describeEvent(event, new Map(), choices)).toBe(
      `Recorded a decision: Use Stripe invoices (replaces "Render PDFs ourselves", "Email every invoice as HTML with a pl...", ${unknown.slice(0, 8)})`,
    );
  });

  it("describes renames, template choices, and membership events in words", () => {
    const names = new Map([["bob", "Bob"]]);
    const say = (event: Parameters<typeof describeEvent>[0]) =>
      describeEvent(event, names, new Map());
    const id = "a".repeat(64);
    expect(say(makeEvent("WorkItemRenamed", { workItem: id, title: "Billing v2" }))).toBe(
      "Renamed a work item to: Billing v2",
    );
    expect(say(makeEvent("TaskRenamed", { task: id, title: "Retries" }))).toBe(
      "Renamed a task to: Retries",
    );
    expect(say(makeEvent("TemplateChosen", { template: "research", version: 2 }))).toBe(
      "Chose the template research (version 2)",
    );
    expect(
      say(
        makeEvent("DeviceRemoved", { member: "bob", device: `${"A".repeat(42)}E`, fromEpoch: 3 }),
      ),
    ).toBe("Removed a device of Bob, starting at key epoch 3");
    // Only the fields the sentence reads.
    expect(say({ kind: "DeviceAdded", body: { member: "bob" } } as never)).toBe(
      "Bob added a device",
    );
    expect(say({ kind: "KeyRotated", body: { epoch: 4 } } as never)).toBe(
      "Rotated the project key (epoch 4)",
    );
  });

  it("leaves out what the author wrote when the text is not shown", () => {
    const id = "a".repeat(64);
    const hide = (event: Parameters<typeof describeEvent>[0]) =>
      describeEvent(event, new Map(), new Map(), false);
    expect(hide(makeEvent("WorkItemRenamed", { workItem: id, title: "Hijacked" }))).toBe(
      "Renamed a work item",
    );
    expect(hide(makeEvent("TaskRenamed", { task: id, title: "Hijacked" }))).toBe("Renamed a task");
    expect(
      hide(makeEvent("FactAdded", { text: "secret", sources: [{ kind: "file", ref: "a.md" }] })),
    ).toBe("Recorded a fact");
    expect(hide(makeEvent("DecisionMade", { choice: "secret", reason: "r" }))).toBe(
      "Recorded a decision",
    );
    // Only the fields the sentence reads.
    const bare = (kind: string, body: unknown) => hide({ kind, body } as never);
    expect(bare("MemberAdded", { member: "bob", name: "Secret name" })).toBe("Added a member");
    expect(bare("WorkItemOpened", { title: "Secret" })).toBe("Opened a work item");
    expect(bare("TaskCreated", { title: "Secret" })).toBe("Created a task");
    expect(bare("HandedOff", { task: id, done: "Secret", remaining: "r" })).toBe(
      "Handed off a task",
    );
  });
});
