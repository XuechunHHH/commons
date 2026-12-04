import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  compareEventOrder,
  type Event,
  EventValidationError,
  eventId,
  eventIdText,
  MAX_TEXT_LENGTH,
  parseEvent,
} from "./events.js";
import { makeEvent, TEST_EPOCH_MS } from "./test-support.js";

const FIXED_EVENT = {
  v: 1,
  kind: "DecisionMade",
  project: "billing-rewrite",
  author: "ana",
  agent: "claude",
  hlc: "001796342400000-000000-ana",
  body: { reason: "Stripe has it", choice: "Use Stripe invoices" },
  sig: "reserved-for-lld-05",
};

const FIXED_EVENT_TEXT =
  '{"agent":"claude","author":"ana","body":{"choice":"Use Stripe invoices","reason":"Stripe has it"},' +
  '"hlc":"001796342400000-000000-ana","kind":"DecisionMade","project":"billing-rewrite","v":1}';

const FIXED_EVENT_ID = "b0ccab8efcd277cf877dc2c9e50beeebdbef61334967ed3b6febf87ebb060625";

const OTHER_ID = "a".repeat(64);

function issuesOf(input: unknown): string[] {
  try {
    parseEvent(input);
  } catch (error) {
    if (error instanceof EventValidationError) {
      return error.issues.map((issue) => `${issue.path}: ${issue.message}`);
    }
    throw error;
  }
  return [];
}

function withBody(event: Event, body: unknown): unknown {
  return { ...event, body };
}

describe("event IDs", () => {
  it("hash the canonical JSON without sig", () => {
    expect(eventIdText(parseEvent(FIXED_EVENT))).toBe(FIXED_EVENT_TEXT);
  });

  it("give a fixed event a fixed known ID", async () => {
    const id = await eventId(parseEvent(FIXED_EVENT));
    expect(id).toBe(FIXED_EVENT_ID);
    expect(id).toBe(createHash("sha256").update(FIXED_EVENT_TEXT, "utf8").digest("hex"));
  });

  it("do not change with key order or the signature", async () => {
    const { sig: _sig, ...unsigned } = FIXED_EVENT;
    const reordered = Object.fromEntries(Object.entries(unsigned).reverse());
    expect(await eventId(parseEvent(reordered))).toBe(FIXED_EVENT_ID);
  });

  it("change with any field", async () => {
    const changed = { ...FIXED_EVENT, body: { ...FIXED_EVENT.body, reason: "Stripe has it." } };
    expect(await eventId(parseEvent(changed))).not.toBe(FIXED_EVENT_ID);
  });
});

describe("compareEventOrder", () => {
  it("orders by clock, then by ID", () => {
    const early = { hlc: "000000000000001-000000-b", id: "f".repeat(64) };
    const late = { hlc: "000000000000002-000000-a", id: "0".repeat(64) };
    const tieLow = { hlc: late.hlc, id: "1".repeat(64) };
    expect([tieLow, late, early].sort(compareEventOrder)).toEqual([early, late, tieLow]);
  });
});

describe("parseEvent", () => {
  it("accepts one valid event of each kind", () => {
    const events = [
      makeEvent("MemberAdded", { member: "bob", name: "Bob" }),
      makeEvent("FactAdded", { text: "x", sources: [{ kind: "url", ref: "https://example.com" }] }),
      makeEvent("DecisionMade", { choice: "x", reason: "y" }),
      makeEvent("WorkItemOpened", { title: "x" }),
      makeEvent("WorkItemClosed", { workItem: OTHER_ID, moves: [] }),
      makeEvent("TaskCreated", { title: "x" }),
      makeEvent("TaskStatusChanged", { task: OTHER_ID, status: "blocked", note: "keys" }),
      makeEvent("Claimed", { task: OTHER_ID, until: TEST_EPOCH_MS + 1 }),
      makeEvent("Released", { claim: OTHER_ID }),
      makeEvent("HandedOff", { task: OTHER_ID, done: "x", left: "y" }),
      makeEvent("Retracted", { target: OTHER_ID, reason: "wrong" }),
    ];
    expect(events.map((event) => event.kind)).toHaveLength(11);
  });

  it("returns the event unchanged", () => {
    expect(parseEvent(FIXED_EVENT)).toEqual(FIXED_EVENT);
  });

  it("requires a decision to have a non-empty reason", () => {
    const event = makeEvent("DecisionMade", { choice: "x", reason: "y" });
    expect(issuesOf(withBody(event, { choice: "x", reason: "   " }))).toEqual([
      "body.reason: a decision needs a non-empty reason",
    ]);
    expect(issuesOf(withBody(event, { choice: "x" }))).toEqual([
      "body.reason: Invalid input: expected string, received undefined",
    ]);
  });

  it("requires a fact to have at least one source", () => {
    const event = makeEvent("FactAdded", { text: "x", sources: [{ kind: "file", ref: "a" }] });
    expect(issuesOf(withBody(event, { text: "x", sources: [] }))).toEqual([
      "body.sources: a fact needs at least one source",
    ]);
  });

  it("requires the clock's member to be the author", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, author: "bob" })).toEqual([
      "hlc: the clock's member id must be the event's author",
    ]);
  });

  it("requires a claim to end after it was made", () => {
    const event = makeEvent("Claimed", { task: OTHER_ID, until: TEST_EPOCH_MS + 1 });
    expect(issuesOf(withBody(event, { task: OTHER_ID, until: TEST_EPOCH_MS }))).toEqual([
      "body.until: a claim must end after the time it was made",
    ]);
  });

  it("refuses to move a task into the work item being closed", () => {
    const event = makeEvent("WorkItemClosed", { workItem: OTHER_ID, moves: [] });
    const body = { workItem: OTHER_ID, moves: [{ task: "b".repeat(64), to: OTHER_ID }] };
    expect(issuesOf(withBody(event, body))).toEqual([
      "body.moves.0.to: a task cannot move into the work item being closed",
    ]);
  });

  it("refuses to move one task twice", () => {
    const event = makeEvent("WorkItemClosed", { workItem: OTHER_ID, moves: [] });
    const move = { task: "b".repeat(64), to: "c".repeat(64) };
    expect(issuesOf(withBody(event, { workItem: OTHER_ID, moves: [move, move] }))).toEqual([
      "body.moves: each task can move only once",
    ]);
  });

  it("reports a malformed clock as a field issue, with the other issues", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, hlc: "now" })).toEqual([
      "hlc: must be a hybrid logical clock value",
    ]);
    expect(issuesOf({ ...event, hlc: "now", body: { title: "" } })).toEqual([
      "hlc: must be a hybrid logical clock value",
      "body.title: Too small: expected string to have >=1 characters",
    ]);
  });

  it("refuses text with a lone surrogate", () => {
    const event = makeEvent("FactAdded", { text: "x", sources: [{ kind: "file", ref: "a" }] });
    expect(
      issuesOf(withBody(event, { text: "x", sources: [{ kind: "file", ref: "r\ud800" }] })),
    ).toEqual(["body.sources.0.ref: must be valid Unicode (no lone surrogate)"]);
  });

  it("names each wrong field", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, v: 2, project: "has space", hlc: "now" })).toEqual([
      "v: Invalid input: expected 1",
      "project: must be a project id",
      "hlc: must be a hybrid logical clock value",
    ]);
  });

  it("refuses unknown fields, because the ID would hash data the graph ignores", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, extra: 1 })).toEqual([': Unrecognized key: "extra"']);
    expect(issuesOf(withBody(event, { title: "x", extra: 1 }))).toEqual([
      'body: Unrecognized key: "extra"',
    ]);
  });

  it("refuses an unknown kind, a malformed reference, and text that is too long", () => {
    const event = makeEvent("TaskStatusChanged", { task: OTHER_ID, status: "done" });
    expect(issuesOf({ ...event, kind: "Deleted" })[0]).toMatch(/^kind: /);
    expect(issuesOf(withBody(event, { task: "TASK-1", status: "done" }))).toEqual([
      "body.task: must be an event ID (64 lowercase hex digits)",
    ]);
    const long = "x".repeat(MAX_TEXT_LENGTH + 1);
    expect(issuesOf(withBody(event, { task: OTHER_ID, status: "done", note: long }))).toHaveLength(
      1,
    );
  });

  it("puts field names, not values, in the error message", () => {
    const event = makeEvent("DecisionMade", { choice: "x", reason: "y" });
    const secret = "do-not-print-this";
    expect(() => parseEvent({ ...event, author: secret })).toThrow(EventValidationError);
    try {
      parseEvent({ ...event, body: { choice: secret, reason: " " } });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
});
