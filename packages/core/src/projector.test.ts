import { describe, expect, it } from "vitest";
import { eventId, eventIdText } from "./events.js";
import { EventIntegrityError, ProjectMismatchError, Projector } from "./projector.js";
import type { GraphStore } from "./store.js";
import {
  makeEvent,
  makeEventWithId,
  nodeMemoryStore,
  STORE_BUILDS,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "./test-support.js";

const HOUR_MS = 60 * 60 * 1000;

function source(ref: string) {
  return [{ kind: "file" as const, ref }];
}

async function setup(open: () => GraphStore = nodeMemoryStore) {
  const store = open();
  const projector = await Projector.open(store, TEST_PROJECT);
  return { store, projector };
}

describe.each(STORE_BUILDS)("Projector on the $name build", ({ open }) => {
  it("adds a member, and the latest name wins", async () => {
    const { store, projector } = await setup(open);
    await projector.apply([
      makeEvent("MemberAdded", { member: "bob", name: "Robert" }, { ms: TEST_EPOCH_MS + 1 }),
      makeEvent("MemberAdded", { member: "bob", name: "Bob" }, { ms: TEST_EPOCH_MS }),
    ]);
    const rows = await store.run("MATCH (m:Member {key: 'bob'}) RETURN m.name AS name");
    expect(rows).toEqual([{ name: "Robert" }]);
  });

  it("adds a fact with its author, sources, entities, task, and contradiction", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const other = await makeEventWithId("FactAdded", {
      text: "Rounding is per line",
      sources: source("docs/tax.md"),
    });
    const fact = await makeEventWithId(
      "FactAdded",
      {
        text: "Rounding is per invoice",
        sources: [
          { kind: "url", ref: "https://example.com/tax" },
          { kind: "command", ref: "npm test" },
        ],
        about: ["tax", "rounding"],
        task: task.id,
        contradicts: [other.id],
      },
      { agent: "claude" },
    );
    await projector.apply([task.event, other.event, fact.event]);
    const [row] = await store.run(
      "MATCH (f:Fact {id: $id})-[:BY]->(m:Member) " +
        "MATCH (f)-[:LEARNED_WHILE]->(t:Task) " +
        "MATCH (f)-[:CONTRADICTS]->(o:Fact) " +
        "RETURN f.text AS text, f.agent AS agent, f.at AS at, m.key AS author, " +
        "t.id AS task, o.id AS other, " +
        "COUNT { (f)-[:SOURCED_FROM]->(:Source) } AS sources, " +
        "COUNT { (f)-[:ABOUT]->(:Entity) } AS entities",
      { id: fact.id },
    );
    expect(row).toEqual({
      text: "Rounding is per invoice",
      agent: "claude",
      at: TEST_EPOCH_MS,
      author: "ana",
      task: task.id,
      other: other.id,
      sources: 2,
      entities: 2,
    });
  });

  it("records a decision that supersedes another, based on a fact, in a work item", async () => {
    const { store, projector } = await setup(open);
    const work = await makeEventWithId("WorkItemOpened", { title: "Invoices" });
    const fact = await makeEventWithId("FactAdded", {
      text: "PDF rendering took 4 days",
      sources: source("notes.md"),
    });
    const old = await makeEventWithId("DecisionMade", {
      choice: "Render PDFs ourselves",
      reason: "No vendor yet",
    });
    const next = await makeEventWithId(
      "DecisionMade",
      {
        choice: "Use Stripe invoices",
        reason: "Stripe has it",
        supersedes: old.id,
        basedOn: [fact.id],
        workItem: work.id,
      },
      { ms: TEST_EPOCH_MS + HOUR_MS },
    );
    await projector.apply([work.event, fact.event, old.event, next.event]);
    const rows = await store.run(
      "MATCH (w:WorkItem)-[:DECIDED]->(d:Decision)-[:SUPERSEDES]->(o:Decision) " +
        "MATCH (d)-[:BASED_ON]->(f:Fact) MATCH (d)-[:BY]->(m:Member) " +
        "RETURN w.id AS work, d.reason AS reason, o.id AS old, f.id AS fact, m.key AS author",
    );
    expect(rows).toEqual([
      { work: work.id, reason: "Stripe has it", old: old.id, fact: fact.id, author: "ana" },
    ]);
    expect(await projector.currentDecisions()).toEqual([next.id]);
  });

  it("opens and closes a work item, moving its open task", async () => {
    const { store, projector } = await setup(open);
    const first = await makeEventWithId("WorkItemOpened", { title: "Billing v1", goal: "Ship" });
    const second = await makeEventWithId("WorkItemOpened", { title: "Billing v2" });
    const task = await makeEventWithId("TaskCreated", { title: "Retries", workItem: first.id });
    const close = makeEvent(
      "WorkItemClosed",
      { workItem: first.id, moves: [{ task: task.id, to: second.id }] },
      { ms: TEST_EPOCH_MS + HOUR_MS },
    );
    // The close arrives first: the result must not depend on it.
    await projector.apply(close);
    await projector.apply([first.event, second.event, task.event]);
    const rows = await store.run(
      "MATCH (w:WorkItem) RETURN w.id AS id, w.status AS status, w.goal AS goal, " +
        "w.opened AS opened, w.closed AS closed ORDER BY w.title",
    );
    expect(rows).toEqual([
      {
        id: first.id,
        status: "closed",
        goal: "Ship",
        opened: TEST_EPOCH_MS,
        closed: TEST_EPOCH_MS + HOUR_MS,
      },
      { id: second.id, status: "open", goal: null, opened: TEST_EPOCH_MS, closed: null },
    ]);
    const links = await store.run(
      "MATCH (a:WorkItem {id: $first})-[:CONTINUED_IN]->(b:WorkItem)-[:HAS]->(t:Task) " +
        "RETURN b.id AS next, t.id AS task, EXISTS { (a)-[:HAS]->(t) } AS kept",
      { first: first.id },
    );
    expect(links).toEqual([{ next: second.id, task: task.id, kept: true }]);
  });

  it("keeps the task status with the latest clock, whatever the arrival order", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const later = makeEvent(
      "TaskStatusChanged",
      { task: task.id, status: "done" },
      { author: "bob", ms: TEST_EPOCH_MS + 2 },
    );
    const earlier = makeEvent(
      "TaskStatusChanged",
      { task: task.id, status: "blocked", note: "waiting on keys" },
      { ms: TEST_EPOCH_MS + 1 },
    );
    const status = async () =>
      store.run("MATCH (t:Task {id: $id}) RETURN t.status AS status", { id: task.id });
    await projector.apply(task.event);
    expect(await status()).toEqual([{ status: "todo" }]);
    await projector.apply(later);
    await projector.apply(earlier);
    expect(await status()).toEqual([{ status: "done" }]);
    const events = await store.run(
      "MATCH (e:Event {kind: 'TaskStatusChanged'}) RETURN count(e) AS n",
    );
    expect(events).toEqual([{ n: 2 }]);
  });

  it("breaks a tie between equal clocks by event ID", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const a = await makeEventWithId(
      "TaskStatusChanged",
      { task: task.id, status: "done" },
      {
        ms: TEST_EPOCH_MS + 5,
      },
    );
    const b = await makeEventWithId(
      "TaskStatusChanged",
      { task: task.id, status: "doing" },
      {
        ms: TEST_EPOCH_MS + 5,
      },
    );
    await projector.apply([b.event, task.event, a.event]);
    const winner = a.id > b.id ? "done" : "doing";
    expect(
      await store.run("MATCH (t:Task {id: $id}) RETURN t.status AS status", { id: task.id }),
    ).toEqual([{ status: winner }]);
  });

  it("records claims, releases, and handoffs", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const claim = await makeEventWithId(
      "Claimed",
      { task: task.id, until: TEST_EPOCH_MS + HOUR_MS },
      { agent: "codex" },
    );
    const release = makeEvent("Released", { claim: claim.id }, { ms: TEST_EPOCH_MS + 10 });
    const handoff = makeEvent(
      "HandedOff",
      { task: task.id, done: "Profiled the lexer", left: "Rewrite the hot loop", to: "bob" },
      { ms: TEST_EPOCH_MS + 20 },
    );
    await projector.apply([release, task.event, claim.event, handoff]);
    expect(
      await store.run(
        "MATCH (t:Task)-[c:CLAIMED_BY]->(m:Member) RETURN c.id AS id, c.until AS until, " +
          "c.agent AS agent, m.key AS member",
      ),
    ).toEqual([{ id: claim.id, until: TEST_EPOCH_MS + HOUR_MS, agent: "codex", member: "ana" }]);
    expect(await store.run("MATCH (r:Release) RETURN r.claim AS claim")).toEqual([
      { claim: claim.id },
    ]);
    expect(
      await store.run(
        "MATCH (h:Handoff)-[:FOR]->(t:Task) MATCH (h)-[:TO]->(m:Member) " +
          "RETURN h.left AS left, t.id AS task, m.key AS to",
      ),
    ).toEqual([{ left: "Rewrite the hot loop", task: task.id, to: "bob" }]);
  });

  it("flags two current decisions that supersede the same decision", async () => {
    const { projector } = await setup(open);
    const old = await makeEventWithId("DecisionMade", { choice: "Postgres", reason: "Known" });
    const a = await makeEventWithId("DecisionMade", {
      choice: "SQLite",
      reason: "Local first",
      supersedes: old.id,
    });
    const b = await makeEventWithId(
      "DecisionMade",
      { choice: "Relate", reason: "Graph queries", supersedes: old.id },
      { author: "bob" },
    );
    await projector.apply([old.event, a.event, b.event]);
    const flags = await projector.flags(TEST_EPOCH_MS);
    expect(flags.supersessionConflicts).toEqual([
      { decision: old.id, supersededBy: [a.id, b.id].sort() },
    ]);
    expect(await projector.currentDecisions()).toEqual([a.id, b.id].sort());

    // Retracting one of them settles the disagreement, and keeps its history.
    await projector.apply(
      makeEvent(
        "Retracted",
        { target: b.id, reason: "Agreed on SQLite" },
        { author: "bob", ms: TEST_EPOCH_MS + 1 },
      ),
    );
    expect((await projector.flags(TEST_EPOCH_MS)).supersessionConflicts).toEqual([]);
    expect(await projector.currentDecisions()).toEqual([a.id]);
  });

  it("flags overlapping live claims, but not released or expired ones", async () => {
    const { projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const ana = await makeEventWithId("Claimed", { task: task.id, until: TEST_EPOCH_MS + HOUR_MS });
    const bob = await makeEventWithId(
      "Claimed",
      { task: task.id, until: TEST_EPOCH_MS + 2 * HOUR_MS },
      { author: "bob" },
    );
    await projector.apply([task.event, ana.event, bob.event]);
    expect((await projector.flags(TEST_EPOCH_MS + 1)).claimOverlaps).toEqual([
      {
        task: task.id,
        claims: [
          { claim: ana.id, member: "ana", until: TEST_EPOCH_MS + HOUR_MS },
          { claim: bob.id, member: "bob", until: TEST_EPOCH_MS + 2 * HOUR_MS },
        ].sort((x, y) => (x.claim < y.claim ? -1 : 1)),
      },
    ]);
    // After Ana's claim ends, only Bob's is live.
    expect((await projector.flags(TEST_EPOCH_MS + HOUR_MS)).claimOverlaps).toEqual([]);
    await projector.apply(
      makeEvent("Released", { claim: bob.id }, { author: "bob", ms: TEST_EPOCH_MS + 5 }),
    );
    expect((await projector.flags(TEST_EPOCH_MS + 1)).claimOverlaps).toEqual([]);
  });

  it("flags facts linked by CONTRADICTS", async () => {
    const { projector } = await setup(open);
    const a = await makeEventWithId("FactAdded", { text: "Per line", sources: source("a.md") });
    const b = await makeEventWithId("FactAdded", {
      text: "Per invoice",
      sources: source("b.md"),
      contradicts: [a.id],
    });
    await projector.apply([b.event, a.event]);
    expect((await projector.flags(TEST_EPOCH_MS)).contradictions).toEqual([
      { fact: b.id, contradicts: a.id },
    ]);
  });

  it("skips an event it already holds", async () => {
    const { projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    expect(await projector.apply([task.event, task.event])).toEqual({
      applied: [task.id],
      skipped: [],
    });
    const before = await projector.dump();
    expect(await projector.apply(task.event)).toEqual({ applied: [], skipped: [task.id] });
    expect(await projector.dump()).toBe(before);
  });

  it("builds the same graph from copies of one event with different signatures", async () => {
    const event = makeEvent("TaskCreated", { title: "Parser speed" });
    const first = await setup(open);
    const second = await setup(open);
    await first.projector.apply({ ...event, sig: "sig-b" });
    await first.projector.apply({ ...event, sig: "sig-a" });
    await second.projector.apply({ ...event, sig: "sig-a" });
    await second.projector.apply(event);
    await second.projector.apply({ ...event, sig: "sig-b" });
    expect(await second.projector.dump()).toBe(await first.projector.dump());
    expect(await first.store.run("MATCH (e:Event) RETURN e.sig AS sig, e.json AS json")).toEqual([
      { sig: "sig-a", json: eventIdText(event) },
    ]);
  });

  it("stores text outside the Basic Multilingual Plane, and refuses a lone surrogate", async () => {
    const { store, projector } = await setup(open);
    const fact = makeEvent("FactAdded", {
      text: "Ship it \u{1F680}",
      sources: [{ kind: "file", ref: "notes/\u{1F4DD}.md" }],
    });
    await projector.apply(fact);
    expect(await store.run("MATCH (s:Source) RETURN s.ref AS ref")).toEqual([
      { ref: "notes/\u{1F4DD}.md" },
    ]);
    const before = await projector.dump();
    const broken = { ...fact, body: { ...fact.body, text: "broken \ud800" } };
    await expect(projector.apply(broken)).rejects.toThrow(/body\.text: must be valid Unicode/);
    expect(await projector.dump()).toBe(before);
  });

  it("rebuilds the same graph from the Event nodes", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    await projector.apply([
      task.event,
      makeEvent("TaskStatusChanged", { task: task.id, status: "doing" }, { ms: TEST_EPOCH_MS + 1 }),
      makeEvent("FactAdded", { text: "Lexer is hot", sources: source("profile.txt") }),
    ]);
    const before = await projector.dump();
    await store.run("MATCH (t:Task) SET t.status = 'tampered'");
    await projector.rebuild();
    expect(await projector.dump()).toBe(before);
  });
});

describe("Projector.apply", () => {
  it("rejects the whole call, writing nothing, if one event is invalid", async () => {
    const { projector } = await setup();
    const valid = makeEvent("TaskCreated", { title: "Parser speed" });
    const before = await projector.dump();
    const invalid = { ...valid, body: { title: "" } };
    await expect(projector.apply([valid, invalid])).rejects.toThrow(/body\.title/);
    expect(await projector.dump()).toBe(before);
  });

  it("rejects an event from another project", async () => {
    const { projector } = await setup();
    const event = makeEvent("TaskCreated", { title: "Parser speed" }, { project: "other" });
    await expect(projector.apply(event)).rejects.toBeInstanceOf(ProjectMismatchError);
  });

  it("rolls back a failed call on the Node.js build", async () => {
    const store = nodeMemoryStore();
    const projector = await Projector.open(
      {
        run: store.run,
        transaction: (work) =>
          store.transaction(async (run) => {
            const result = await work(run);
            throw new Error(`fail after ${JSON.stringify(result)}`);
          }),
      },
      TEST_PROJECT,
    );
    await expect(
      projector.apply(makeEvent("TaskCreated", { title: "Parser speed" })),
    ).rejects.toThrow(/fail after/);
    expect(await store.run("MATCH (n) RETURN count(n) AS n")).toEqual([{ n: 0 }]);
  });

  it("serializes concurrent calls on one Projector", async () => {
    const { store, projector } = await setup();
    const events = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        makeEventWithId("TaskCreated", { title: `Task ${index}` }, { counter: index }),
      ),
    );
    const results = await Promise.all(events.map(({ event }) => projector.apply(event)));
    expect(results.flatMap((result) => result.applied).sort()).toEqual(
      events.map(({ id }) => id).sort(),
    );
    expect(await store.run("MATCH (e:Event) RETURN count(e) AS n")).toEqual([{ n: 20 }]);
  });
});

describe("Projector.rebuild", () => {
  it("refuses a stored event that no longer hashes to its ID", async () => {
    const { store, projector } = await setup();
    const event = makeEvent("TaskCreated", { title: "Parser speed" });
    await projector.apply(event);
    const tampered = JSON.stringify({ ...event, body: { title: "Something else" } });
    await store.run("MATCH (e:Event {id: $id}) SET e.json = $json", {
      id: await eventId(event),
      json: tampered,
    });
    await expect(projector.rebuild()).rejects.toBeInstanceOf(EventIntegrityError);
  });
});
