// L1 tests of the `check` query (LLD-14) on small graphs, on both Relate builds.

import { describe, expect, it } from "vitest";
import { formatHlc } from "../clock.js";
import type { EventBody, EventKind } from "../events.js";
import { parseEvent } from "../events.js";
import { sourceEntityId } from "../sources/ids.js";
import type { GraphStore } from "../store.js";
import {
  type EventOptions,
  makeEventWithId,
  nodeMemoryStore,
  openTestProjector,
  TEST_EPOCH_MS,
  TEST_PROJECT,
  wasmMemoryStore,
} from "../test-support.js";
import { CheckInputError, check } from "./check.js";

const MINUTE = 60_000;
const at = (minutes: number) => TEST_EPOCH_MS + minutes * MINUTE;
const iso = (minutes: number) => new Date(at(minutes)).toISOString().replace(".000Z", "Z");

const ISSUE = "owner/repo#9";

// A project with Ana, and helpers that write events at a minute after the epoch.
async function project(store: GraphStore) {
  const projector = await openTestProjector(store);
  const write = async <K extends EventKind>(
    kind: K,
    body: EventBody<K>,
    minutes: number,
    options: EventOptions = {},
  ) => {
    const { event, id } = await makeEventWithId(kind, body, { ms: at(minutes), ...options });
    const result = await projector.apply(event);
    expect(result.outcomes[0]?.status).toBe("applied");
    return id;
  };
  await write("MemberAdded", { member: "ana", name: "Ana Ruiz" }, 0);
  const issue = await sourceEntityId(TEST_PROJECT, "github", ISSUE);
  const seen = (
    minutes: number,
    updated: number,
    excerpt: string,
    state: Pick<EventBody<"SourceItemSeen">, "status"> = { status: "open" },
  ) =>
    write(
      "SourceItemSeen",
      {
        system: "github",
        externalId: ISSUE,
        type: "issue",
        url: "https://github.com/owner/repo/issues/9",
        title: "Finance needs a PDF",
        updatedAt: iso(updated),
        excerpt,
        via: "daemon",
        ...state,
      },
      minutes,
    );
  const fact = (minutes: number, extra: Partial<EventBody<"FactAdded">> = {}, agent?: string) =>
    write(
      "FactAdded",
      {
        text: `Fact at minute ${minutes}`,
        sources: [{ kind: "file", ref: "notes.md" }],
        ...extra,
      },
      minutes,
      agent === undefined ? {} : { agent },
    );
  const decide = (minutes: number, basedOn?: string[]) =>
    write(
      "DecisionMade",
      { choice: `Choice at minute ${minutes}`, reason: "Because", ...(basedOn ? { basedOn } : {}) },
      minutes,
      { agent: "claude" },
    );
  return { projector, write, issue, seen, fact, decide };
}

const BUILDS = [
  ["Node.js", nodeMemoryStore],
  ["WebAssembly", wasmMemoryStore],
] as const;

describe.each(BUILDS)("check on Relate's %s build", (_build, makeStore) => {
  it("finds nothing wrong with a decision on a sourced fact", async () => {
    const store = makeStore();
    const { fact, decide } = await project(store);
    const f = await fact(1);
    await decide(2, [f]);
    const result = await check(store);
    expect(result).toMatchObject({ flags: [], decisions: 1 });
    expect(result.ms).toBeGreaterThanOrEqual(0);
  });

  it("compares a decision's time and an item's updatedAt in milliseconds", async () => {
    const store = makeStore();
    const { seen, decide, issue } = await project(store);
    await seen(1, 1, "Version one");
    const d = await decide(10, [issue]);
    // Updated exactly at the decision's time: the decision saw it.
    await seen(20, 10, "Version two");
    expect((await check(store)).flags).toEqual([]);
    // One second later than the decision: it changed after.
    await seen(30, 10 + 1 / 60, "Version three");
    const [flag] = (await check(store)).flags;
    expect(flag).toMatchObject({ kind: "changed", decision: { id: d } });
    expect(flag?.evidence).toMatchObject({ used: "Version two", now: "Version three" });
  });

  it("flags a decision whose item changed after it, with the text it used and the text now", async () => {
    const store = makeStore();
    const { seen, decide, issue } = await project(store);
    await seen(1, 1, "PDF attached");
    const d = await decide(10, [issue]);
    await seen(2 * 24 * 60, 2 * 24 * 60 - 4, "PDF attached, with the VAT number");
    const result = await check(store);
    expect(result.flags).toEqual([
      {
        kind: "changed",
        decision: {
          id: d,
          choice: "Choice at minute 10",
          at: new Date(at(10)).toISOString(),
          author: "Ana Ruiz",
          agent: "claude",
        },
        reason: "Rests on GitHub #9, which changed on Dec 5.",
        evidence: {
          id: issue,
          label: "GitHub #9: Finance needs a PDF",
          used: "PDF attached",
          now: "PDF attached, with the VAT number",
          changedAt: iso(2 * 24 * 60 - 4),
          url: "https://github.com/owner/repo/issues/9",
        },
      },
    ]);
  });

  it("flags a decision on a local folder's doc that changed after it, with no url", async () => {
    const store = makeStore();
    const { write, decide } = await project(store);
    const doc = await sourceEntityId(TEST_PROJECT, "folder", "docs/adr/0003.md");
    const seen = (minutes: number, excerpt: string) =>
      write(
        "SourceItemSeen",
        {
          system: "folder",
          externalId: "docs/adr/0003.md",
          type: "doc",
          title: "ADR 3: Use Relate",
          status: "open",
          updatedAt: iso(minutes),
          excerpt,
          parent: "docs",
          via: "daemon",
        },
        minutes,
      );
    await seen(1, "Use Relate");
    const d = await decide(10, [doc]);
    await seen(20, "Use Relate, with WebAssembly");
    const [flag] = (await check(store)).flags;
    expect(flag).toMatchObject({
      kind: "changed",
      decision: { id: d },
      evidence: { id: doc, label: "Folder: ADR 3: Use Relate", url: null },
    });
  });

  it("does not flag an item closed after the decision, and flags it when it reopens", async () => {
    const store = makeStore();
    const { seen, decide, issue } = await project(store);
    await seen(1, 1, "PDF attached");
    const d = await decide(10, [issue]);
    // Closing it, as the decision led to, says nothing new.
    await seen(20, 19, "PDF attached", { status: "closed" });
    expect((await check(store)).flags).toEqual([]);
    // Reopening it moves it back to open, after a decision made while it was open: no flag.
    await seen(30, 29, "PDF attached", { status: "open" });
    expect((await check(store)).flags).toEqual([]);
    // A decision made while it was closed is flagged when it reopens.
    await seen(40, 39, "PDF attached", { status: "done" });
    const onDone = await decide(50, [issue]);
    await seen(60, 59, "PDF attached", { status: "doing" });
    const flags = (await check(store)).flags;
    expect(flags.map((flag) => [flag.decision.id, flag.reason])).toEqual([
      [onDone, "Rests on GitHub #9, which was reopened on Dec 4."],
    ]);
    expect(d).not.toBe(onDone);
  });

  it("flags an edit of the content after the decision, even while it is closed", async () => {
    const store = makeStore();
    const { seen, decide, issue } = await project(store);
    await seen(1, 1, "PDF attached");
    const d = await decide(10, [issue]);
    await seen(20, 19, "PDF attached", { status: "closed" });
    await seen(30, 29, "PDF attached, with the VAT number", { status: "closed" });
    const [flag] = (await check(store)).flags;
    expect(flag).toMatchObject({
      decision: { id: d },
      reason: "Rests on GitHub #9, which changed on Dec 4.",
      evidence: { used: "PDF attached", now: "PDF attached, with the VAT number" },
    });
  });

  it("flags a decision on a fact whose cited item changed, and one on a retracted fact", async () => {
    const store = makeStore();
    const { seen, fact, decide, write } = await project(store);
    await seen(1, 1, "Old");
    const cites = await fact(2, { sources: [{ kind: "other", ref: `github:${ISSUE}` }] });
    const onCited = await decide(3, [cites]);
    const gone = await fact(4);
    const onGone = await decide(5, [gone]);
    await seen(10, 9, "New");
    await write("Retracted", { target: gone, targetKind: "FactAdded", reason: "Wrong" }, 11);
    const flags = (await check(store)).flags;
    expect(flags.map((flag) => [flag.kind, flag.decision.id, flag.reason])).toEqual([
      ["changed", onGone, "Rests on a fact that was retracted on Dec 4."],
      ["changed", onCited, "Rests on a fact from GitHub #9, which changed on Dec 4."],
    ]);
  });

  it("flags a decision on a fact that a later fact contradicts, not an earlier one", async () => {
    const store = makeStore();
    const { fact, decide } = await project(store);
    const base = await fact(1);
    const earlier = await fact(2, { contradicts: [base] });
    const d = await decide(3, [base]);
    expect((await check(store)).flags).toEqual([]);
    const later = await fact(4, { contradicts: [base] });
    const [flag] = (await check(store)).flags;
    expect(flag).toMatchObject({
      kind: "contradicted",
      decision: { id: d },
      reason: "A fact recorded on Dec 4 is marked as contradicting a fact it rests on.",
      evidence: { id: base, used: "Fact at minute 1", now: "Fact at minute 4" },
    });
    expect(earlier).not.toBe(later);
  });

  it("flags a decision with no evidence", async () => {
    const store = makeStore();
    const { decide } = await project(store);
    const d = await decide(1);
    expect((await check(store)).flags).toEqual([
      expect.objectContaining({
        kind: "no-evidence",
        decision: expect.objectContaining({ id: d }),
        evidence: null,
      }),
    ]);
  });

  it("flags a decision whose every fact is only an agent's word", async () => {
    const store = makeStore();
    const { fact, decide } = await project(store);
    const word = { sources: [{ kind: "other" as const, ref: "I read it somewhere" }] };
    const a = await fact(1, word, "claude");
    const b = await fact(2, word, "codex");
    const d = await decide(3, [a, b]);
    // A person's word, or an agent's fact with a file, is not agent-only.
    const person = await fact(4, word);
    const sourced = await fact(5, {}, "claude");
    await decide(6, [a, person]);
    await decide(7, [a, sourced]);
    const flags = (await check(store)).flags;
    expect(flags.map((flag) => [flag.kind, flag.decision.id])).toEqual([["agent-only", d]]);
  });

  it("skips a superseded decision, and a flag a person reaffirmed after its cause", async () => {
    const store = makeStore();
    const { decide, write, fact } = await project(store);
    const old = await decide(1);
    await write(
      "DecisionMade",
      { choice: "Newer", reason: "Better", supersedes: [old], basedOn: [await fact(2)] },
      3,
    );
    const lone = await decide(4);
    expect((await check(store)).flags.map((flag) => flag.decision.id)).toEqual([lone]);
    await write("DecisionReaffirmed", { decision: lone, reason: "We checked" }, 5);
    expect((await check(store)).flags).toEqual([]);
    // As of before the reaffirmation, the flag stands.
    expect((await check(store, { at: at(4) })).flags).toHaveLength(1);
  });

  it("keeps a reaffirmation when another import sees the same version again", async () => {
    const store = makeStore();
    const { seen, decide, issue, write } = await project(store);
    await seen(1, 1, "Old");
    const d = await decide(2, [issue]);
    await seen(10, 9, "New");
    await write("DecisionReaffirmed", { decision: d, reason: "Still holds" }, 11);
    expect((await check(store)).flags).toEqual([]);
    // A second daemon imports the same version later, with another author.
    await write("MemberAdded", { member: "bob", name: "Bob Okafor" }, 12);
    const { event } = await makeEventWithId(
      "SourceItemSeen",
      {
        system: "github",
        externalId: ISSUE,
        type: "issue",
        url: "https://github.com/owner/repo/issues/9",
        title: "Finance needs a PDF",
        status: "open",
        updatedAt: iso(9),
        excerpt: "New",
        via: "daemon",
      },
      { ms: at(20), author: "bob" },
    );
    expect((await (await openTestProjector(store)).apply(event)).outcomes[0]?.status).toBe(
      "applied",
    );
    expect((await check(store)).flags).toEqual([]);
  });

  it("flags again when the cause comes after the reaffirmation", async () => {
    const store = makeStore();
    const { fact, decide, write } = await project(store);
    const base = await fact(1);
    const d = await decide(2, [base]);
    await fact(3, { contradicts: [base] });
    await write("DecisionReaffirmed", { decision: d, reason: "Still holds" }, 4);
    expect((await check(store)).flags).toEqual([]);
    await fact(5, { contradicts: [base] });
    expect((await check(store)).flags.map((flag) => flag.kind)).toEqual(["contradicted"]);
  });

  it("checks one decision, by ID or words, or the decisions of a task", async () => {
    const store = makeStore();
    const { decide, write, fact } = await project(store);
    const work = await write("WorkItemOpened", { title: "Invoices" }, 1);
    const task = await write("TaskCreated", { title: "Send", workItem: work }, 2);
    const inWork = await write(
      "DecisionMade",
      { choice: "Use Stripe", reason: "r", workItem: work },
      3,
    );
    const learned = await fact(4, { task });
    const onLearned = await decide(5, [learned]);
    const other = await decide(6);
    expect((await check(store, { decision: other })).flags.map((f) => f.decision.id)).toEqual([
      other,
    ]);
    expect((await check(store, { decision: "stripe" })).decisions).toBe(1);
    const forTask = await check(store, { task });
    expect(forTask.decisions).toBe(2);
    expect(forTask.flags.map((f) => f.decision.id)).toEqual([inWork]);
    expect(onLearned).not.toBe(inWork);
    // A replaced decision is checked through its newest replacement.
    const newer = await write(
      "DecisionMade",
      { choice: "Newer", reason: "r", supersedes: [other] },
      7,
    );
    expect((await check(store, { decision: other })).flags.map((f) => f.decision.id)).toEqual([
      newer,
    ]);
    await expect(check(store, { decision: "nothing like it" })).rejects.toThrow(CheckInputError);
    await expect(check(store, { task: "0".repeat(64) })).rejects.toThrow("No task has id");
  });

  it("finds a decision by its words in any order, as recall does", async () => {
    const store = makeStore();
    const { write } = await project(store);
    const postgres = await write(
      "DecisionMade",
      { choice: "Use Postgres for invoices", reason: "r" },
      1,
    );
    await write("DecisionMade", { choice: "Use Postgres for search", reason: "r" }, 2);
    const found = await check(store, { decision: "Postgres invoices" });
    expect(found.decisions).toBe(1);
    expect(found.flags.map((flag) => flag.decision.id)).toEqual([postgres]);
    expect((await check(store, { decision: "invoices, postgres" })).decisions).toBe(1);
    // Every word must be in the choice, not just one.
    await expect(check(store, { decision: "Postgres billing" })).rejects.toThrow(CheckInputError);
  });
});

describe("DecisionReaffirmed", () => {
  it("is refused when an agent writes it", () => {
    const event = (agent?: string) => ({
      v: 1,
      kind: "DecisionReaffirmed",
      project: TEST_PROJECT,
      author: "ana",
      ...(agent === undefined ? {} : { agent }),
      hlc: formatHlc({ ms: at(1), counter: 0, member: "ana" }),
      body: { decision: "a".repeat(64), reason: "Still holds" },
    });
    expect(parseEvent(event()).kind).toBe("DecisionReaffirmed");
    expect(() => parseEvent(event("claude"))).toThrow(
      "a person reaffirms a decision, not an agent",
    );
  });
});
