import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  compareEventOrder,
  EVENT_KINDS,
  type Event,
  EventValidationError,
  eventId,
  eventIdText,
  eventSchema,
  MAX_CLAIM_MS,
  MAX_EVENT_LENGTH,
  MAX_LIST_LENGTH,
  MAX_NAME_LENGTH,
  MAX_SIG_LENGTH,
  MAX_TEXT_LENGTH,
  parseEvent,
  readEvent,
} from "./events.js";
import { makeEvent, TEST_CREATOR, TEST_EPOCH_MS } from "./test-support.js";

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
// Two 32-byte keys as unpadded base64url (43 characters, last one from the 16 that fit).
const SIGN_KEY = `${"A".repeat(42)}E`;
const BOX_KEY = `${"B".repeat(42)}A`;
const KEY_ID = `${"C".repeat(42)}w`;
// A well-formed 64-byte signature (86 characters); the schema checks its shape only.
const PROOF = `${"P".repeat(85)}A`;
const DEVICE = { sign: SIGN_KEY, box: BOX_KEY, proof: PROOF };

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
    expect(await eventId(parseEvent({ ...FIXED_EVENT, sig: "another-signature" }))).toBe(
      FIXED_EVENT_ID,
    );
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
  it("has one schema variant for each event kind", () => {
    expect(eventSchema.options.map((option) => option.shape.kind.value)).toEqual([...EVENT_KINDS]);
  });

  it("accepts one valid event of each kind", () => {
    const events = [
      makeEvent("MemberAdded", { member: "bob", name: "Bob" }),
      makeEvent("DeviceAdded", { member: TEST_CREATOR, device: DEVICE }),
      makeEvent("DeviceRemoved", { member: "bob", device: SIGN_KEY, fromEpoch: 1 }),
      makeEvent("KeyRotated", {
        epoch: 1,
        keyId: KEY_ID,
        rotation: { epoch: 1, keyId: KEY_ID },
        manifest: { epoch: 1, keyId: KEY_ID },
      }),
      makeEvent("FactAdded", { text: "x", sources: [{ kind: "url", ref: "https://example.com" }] }),
      makeEvent("DecisionMade", { choice: "x", reason: "y" }),
      makeEvent("WorkItemOpened", { title: "x" }),
      makeEvent("WorkItemClosed", { workItem: OTHER_ID, moves: [] }),
      makeEvent("TaskCreated", { title: "x" }),
      makeEvent("TaskStatusChanged", { task: OTHER_ID, status: "blocked", note: "keys" }),
      makeEvent("Claimed", { task: OTHER_ID, until: TEST_EPOCH_MS + 1 }),
      makeEvent("Released", { claim: OTHER_ID }),
      makeEvent("HandedOff", { task: OTHER_ID, done: "x", remaining: "y" }),
      makeEvent("Retracted", { target: OTHER_ID, targetKind: "FactAdded", reason: "wrong" }),
      makeEvent("WorkItemRenamed", { workItem: OTHER_ID, title: "y" }),
      makeEvent("TaskRenamed", { task: OTHER_ID, title: "y" }),
      makeEvent("TemplateChosen", { template: "feature-work", version: 1 }),
      makeEvent("SourceItemSeen", {
        system: "github",
        externalId: "owner/repo#1",
        type: "issue",
        url: "https://github.com/owner/repo/issues/1",
        title: "x",
        status: "open",
        updatedAt: "2026-12-04T00:00:00Z",
        via: "daemon",
      }),
      makeEvent("UpdateProposed", {
        target: OTHER_ID,
        system: "github",
        externalId: "owner/repo#1",
        baseUpdatedAt: "2026-12-04T00:00:00Z",
        change: [{ op: "set-state", to: "closed" }],
        reason: "The task is done",
      }),
      makeEvent("UpdateDecided", { proposal: OTHER_ID, decision: "approved" }),
      makeEvent("UpdateSent", { proposal: OTHER_ID, outcome: "sent" }),
      makeEvent("SkillShared", { name: "notes", description: "x", body: "y" }),
      makeEvent("McpServerShared", {
        name: "linear",
        description: "x",
        transport: { type: "http", url: "https://mcp.example.com/" },
        env: [],
      }),
      makeEvent("SetupRemoved", { target: OTHER_ID }),
      makeEvent("DecisionReaffirmed", { decision: OTHER_ID, reason: "It still holds" }),
    ];
    expect(events.map((event) => event.kind)).toEqual([...EVENT_KINDS]);
  });

  it("refuses an event nested deeper than crypto opens, before anything recursive reads it", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 40; i++) {
      deep = { deeper: deep };
    }
    const rotation = (inner: unknown) =>
      withBody(
        makeEvent("KeyRotated", {
          epoch: 1,
          keyId: KEY_ID,
          rotation: { epoch: 1, keyId: KEY_ID },
          manifest: { epoch: 1, keyId: KEY_ID },
        }),
        {
          epoch: 1,
          keyId: KEY_ID,
          rotation: { epoch: 1, keyId: KEY_ID, inner },
          manifest: { epoch: 1, keyId: KEY_ID },
        },
      );
    expect(() => parseEvent(rotation(deep))).toThrow(/nests deeper than 32 levels/);
    // Even a value far too deep for a recursive walker is refused, not a stack overflow.
    let abyss: unknown = 0;
    for (let i = 0; i < 100_000; i++) {
      abyss = [abyss];
    }
    expect(() => parseEvent(rotation(abyss))).toThrow(/nests deeper than 32 levels/);
    // 31 levels in all still parse: the event, its body, the rotation, and 28 more.
    let fits: unknown = "x";
    for (let i = 0; i < 28; i++) {
      fits = { deeper: fits };
    }
    expect(parseEvent(rotation(fits)).kind).toBe("KeyRotated");
  });

  it("checks membership events: device keys, the adder, and the rotation's epoch and key ID", () => {
    const added = makeEvent("MemberAdded", { member: "bob", name: "Bob", device: DEVICE });
    expect(parseEvent(added).body).toEqual({ member: "bob", name: "Bob", device: DEVICE });
    expect(
      issuesOf(withBody(added, { member: "bob", name: "Bob", device: { ...DEVICE, box: "x" } })),
    ).toEqual(["body.device.box: must be a 32-byte base64url public key"]);
    // A 43-character key whose last character carries bits a 32-byte key cannot have.
    expect(
      issuesOf(
        withBody(added, {
          member: "bob",
          name: "Bob",
          device: { ...DEVICE, sign: `${SIGN_KEY.slice(0, 42)}B` },
        }),
      ),
    ).toEqual(["body.device.sign: must be a 32-byte base64url public key"]);
    expect(
      issuesOf(
        withBody(added, { member: "bob", name: "Bob", device: { ...DEVICE, proof: "short" } }),
      ),
    ).toEqual(["body.device.proof: must be a 64-byte base64url signature"]);
    const device = makeEvent("DeviceAdded", { member: TEST_CREATOR, device: DEVICE });
    expect(issuesOf(withBody(device, { member: "bob", device: DEVICE }))).toEqual([
      "body.member: a device is added by its own member",
    ]);
    const rotated = makeEvent("KeyRotated", {
      epoch: 1,
      keyId: KEY_ID,
      rotation: { epoch: 1, keyId: KEY_ID },
      manifest: { epoch: 1, keyId: KEY_ID },
    });
    expect(
      issuesOf(
        withBody(rotated, {
          epoch: 1,
          keyId: KEY_ID,
          rotation: { epoch: 2, keyId: KEY_ID },
          manifest: { epoch: 1, keyId: KEY_ID },
        }),
      ),
    ).toEqual(["body: the rotation and manifest must name the event's epoch and key ID"]);
    const removed = makeEvent("DeviceRemoved", { member: "bob", device: SIGN_KEY, fromEpoch: 1 });
    expect(issuesOf(withBody(removed, { member: "bob", device: SIGN_KEY, fromEpoch: 0 }))).toEqual([
      "body.fromEpoch: Too small: expected number to be >0",
    ]);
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

  it.each([
    ["fact text", "FactAdded", { text: " ", sources: [{ kind: "file", ref: "a" }] }, "body.text"],
    [
      "a source ref",
      "FactAdded",
      { text: "x", sources: [{ kind: "file", ref: "  " }] },
      "body.sources.0.ref",
    ],
    ["a decision choice", "DecisionMade", { choice: "\t", reason: "y" }, "body.choice"],
    ["a title", "TaskCreated", { title: " " }, "body.title"],
    ["a member name", "MemberAdded", { member: "bob", name: "" }, "body.name"],
    ["handoff text", "HandedOff", { task: OTHER_ID, done: "x", remaining: " " }, "body.remaining"],
  ] as const)("refuses blank %s", (_name, kind, body, path) => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, kind, body })).toEqual([`${path}: must not be blank`]);
  });

  it.each([
    ["text", { title: "x", note: "x".repeat(MAX_TEXT_LENGTH + 1) }],
    ["a name", { title: "x".repeat(MAX_NAME_LENGTH + 1) }],
  ])("refuses %s that is too long", (_name, body) => {
    const event = makeEvent("TaskStatusChanged", { task: OTHER_ID, status: "done" });
    const input =
      "note" in body
        ? withBody(event, { task: OTHER_ID, status: "done", note: body.note })
        : { ...event, kind: "TaskCreated", body };
    expect(issuesOf(input)).toHaveLength(1);
    expect(issuesOf(input)[0]).toMatch(/^body\.(note|title): Too big: expected string to have <=/);
  });

  it("refuses a list that is too long", () => {
    const event = makeEvent("FactAdded", { text: "x", sources: [{ kind: "file", ref: "a" }] });
    const sources = Array.from({ length: MAX_LIST_LENGTH + 1 }, () => ({ kind: "file", ref: "a" }));
    expect(issuesOf(withBody(event, { text: "x", sources }))).toEqual([
      `body.sources: Too big: expected array to have <=${MAX_LIST_LENGTH} items`,
    ]);
  });

  it("refuses a signature that is too long, and a bad agent name", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, sig: "s".repeat(MAX_SIG_LENGTH + 1) })).toEqual([
      `sig: Too big: expected string to have <=${MAX_SIG_LENGTH} characters`,
    ]);
    expect(issuesOf({ ...event, agent: "claude code" })).toEqual(["agent: must be an agent name"]);
  });

  it("refuses an event longer than the limit, whatever its kind", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    const unknown = { ...event, kind: "Future", body: { blob: "x".repeat(MAX_EVENT_LENGTH) } };
    expect(issuesOf(unknown)).toEqual([
      `: the event is longer than ${MAX_EVENT_LENGTH} characters`,
    ]);
  });

  it("requires the clock's member to be the author", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, author: "bob" })).toEqual([
      "hlc: the clock's member id must be the event's author",
    ]);
  });

  it("requires a claim to end after it was made, and within 7 days", () => {
    const event = makeEvent("Claimed", { task: OTHER_ID, until: TEST_EPOCH_MS + 1 });
    expect(issuesOf(withBody(event, { task: OTHER_ID, until: TEST_EPOCH_MS }))).toEqual([
      "body.until: a claim must end after the time it was made",
    ]);
    expect(
      issuesOf(withBody(event, { task: OTHER_ID, until: TEST_EPOCH_MS + MAX_CLAIM_MS + 1 })),
    ).toEqual(["body.until: a claim can last at most 7 days"]);
    expect(
      issuesOf(withBody(event, { task: OTHER_ID, until: TEST_EPOCH_MS + MAX_CLAIM_MS })),
    ).toEqual([]);
  });

  it("refuses to retract a release or a retraction", () => {
    const event = makeEvent("Retracted", {
      target: OTHER_ID,
      targetKind: "FactAdded",
      reason: "x",
    });
    for (const targetKind of ["Released", "Retracted"]) {
      expect(issuesOf(withBody(event, { target: OTHER_ID, targetKind, reason: "x" }))).toEqual([
        "body.targetKind: must be a kind of event that can be retracted",
      ]);
    }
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

  it("reports a malformed clock as a field issue", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, hlc: "now" })).toEqual([
      "hlc: must be a hybrid logical clock value",
    ]);
  });

  it("names each wrong field of the envelope", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(issuesOf({ ...event, v: 0, project: "has space", hlc: "now" })).toEqual([
      "v: Too small: expected number to be >0",
      "project: must be a project id",
      "hlc: must be a hybrid logical clock value",
    ]);
  });

  it("refuses unknown fields without repeating their names", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    const secret = "secret_password_hunter2";
    expect(issuesOf({ ...event, [secret]: 1 })).toEqual([": unknown field"]);
    expect(issuesOf(withBody(event, { title: "x", [secret]: 1 }))).toEqual(["body: unknown field"]);
    expect(() => parseEvent({ ...event, [secret]: 1 })).toThrow(EventValidationError);
    expect(() => parseEvent({ ...event, [secret]: 1 })).not.toThrow(secret);
  });

  it("puts field names, not values, in the error message", () => {
    const event = makeEvent("DecisionMade", { choice: "x", reason: "y" });
    const secret = "do-not-print-this";
    expect(() => parseEvent({ ...event, author: secret })).toThrow(EventValidationError);
    expect(() => parseEvent({ ...event, author: secret })).not.toThrow(secret);
    expect(() => parseEvent({ ...event, body: { choice: secret, reason: " " } })).toThrow(
      "body.reason: a decision needs a non-empty reason",
    );
    expect(() => parseEvent({ ...event, body: { choice: secret, reason: " " } })).not.toThrow(
      secret,
    );
  });

  it("refuses text with a lone surrogate", () => {
    const event = makeEvent("FactAdded", { text: "x", sources: [{ kind: "file", ref: "a" }] });
    expect(
      issuesOf(withBody(event, { text: "x", sources: [{ kind: "file", ref: "r\ud800" }] })),
    ).toEqual(["body.sources.0.ref: must be valid Unicode (no lone surrogate)"]);
  });

  it("refuses a malformed reference", () => {
    const event = makeEvent("TaskStatusChanged", { task: OTHER_ID, status: "done" });
    expect(issuesOf(withBody(event, { task: "TASK-1", status: "done" }))).toEqual([
      "body.task: must be an event ID (64 lowercase hex digits)",
    ]);
  });
});

describe("readEvent", () => {
  it("reads an event of a newer version as unknown, keeping its extra fields", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    const newer = { ...event, v: 2, priority: "high", body: { title: "x", size: 3 } };
    expect(readEvent(newer)).toEqual({
      known: false,
      event: newer,
      reason: "schema version 2 is newer than this code",
    });
  });

  it("reads an event of an unknown kind as unknown", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    const read = readEvent({ ...event, kind: "TaskEstimated", body: { hours: 3 } });
    expect(read).toMatchObject({
      known: false,
      reason: "event kind TaskEstimated is unknown to this code",
    });
  });

  it("still refuses an unknown event without the fields every event has", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(() => readEvent({ ...event, v: 2, author: "bob" })).toThrow(
      "hlc: the clock's member id must be the event's author",
    );
    expect(() => readEvent({ ...event, kind: "lowercase" })).toThrow("kind: must be an event kind");
  });

  it("reads a known version and kind strictly", () => {
    const event = makeEvent("TaskCreated", { title: "x" });
    expect(readEvent(event)).toEqual({ known: true, event });
    expect(() => readEvent({ ...event, body: { title: "x", size: 3 } })).toThrow(
      "body: unknown field",
    );
  });
});
