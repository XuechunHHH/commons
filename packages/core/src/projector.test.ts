import { describe, expect, it } from "vitest";
import { proveDeviceKeys } from "./crypto/device-proof.js";
import { generateDeviceKeys } from "./crypto/keys.js";
import { eventId, eventIdText } from "./events.js";
import {
  EventIntegrityError,
  ProjectMismatchError,
  Projector,
  TooManyEventsError,
} from "./projector.js";
import type { GraphStore } from "./store.js";
import {
  makeEvent,
  makeEventWithId,
  nodeMemoryStore,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
  wasmMemoryStore,
} from "./test-support.js";

const HOUR_MS = 60 * 60 * 1000;
const OTHER_ID = "a".repeat(64);

function source(ref: string) {
  return [{ kind: "file" as const, ref }];
}

async function setup(open: () => GraphStore = nodeMemoryStore) {
  const store = open();
  const projector = await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
  return { store, projector };
}

const SIGN_KEY = `${"A".repeat(42)}E`;
const KEY_ID = `${"C".repeat(42)}w`;

describe.each(STORE_BUILDS)("Projector on the $name build", ({ open }) => {
  it("records a device for its member only with the device's proof, whatever the event order", async () => {
    const phone = await generateDeviceKeys();
    const laptop = await generateDeviceKeys();
    const phoneProof = await proveDeviceKeys(TEST_PROJECT, "bob", phone);
    const laptopProof = await proveDeviceKeys(TEST_PROJECT, "bob", laptop);
    // Bob proves the phone again later with a new box key; the earliest claim stands.
    const phoneAgain = await proveDeviceKeys(TEST_PROJECT, "bob", {
      sign: phone.sign,
      box: laptop.box,
    });
    // Mallory names Bob's phone for herself with her own proof: it does not verify.
    const mallory = await generateDeviceKeys();
    const malloryProof = await proveDeviceKeys(TEST_PROJECT, "mallory", mallory);
    const events = [
      makeEvent(
        "MemberAdded",
        { member: "bob", name: "Bob", device: phoneProof },
        { author: "bob" },
      ),
      makeEvent(
        "DeviceAdded",
        { member: "bob", device: laptopProof },
        { author: "bob", ms: TEST_EPOCH_MS + 1 },
      ),
      makeEvent(
        "DeviceAdded",
        { member: "bob", device: phoneAgain },
        { author: "bob", ms: TEST_EPOCH_MS + 2 },
      ),
      makeEvent(
        "DeviceAdded",
        { member: "mallory", device: { ...malloryProof, sign: phoneProof.sign } },
        { author: "mallory", ms: TEST_EPOCH_MS - 1 },
      ),
      // A MemberAdded for Bob written by someone else records nothing.
      makeEvent(
        "MemberAdded",
        { member: "bob", name: "Bob", device: malloryProof },
        { author: "mallory" },
      ),
    ];
    const devices = (store: GraphStore) =>
      store.run(
        "MATCH (d:Device) WHERE d.member IS NOT NULL " +
          "RETURN d.member AS member, d.key AS key, d.box AS box ORDER BY key",
      );
    const forward = await setup(open);
    await forward.projector.apply(events);
    const backward = await setup(open);
    await backward.projector.apply([...events].reverse());
    const expected = [
      { member: "bob", key: phoneProof.sign, box: phoneProof.box },
      { member: "bob", key: laptopProof.sign, box: laptopProof.box },
    ].sort((a, b) => (a.key < b.key ? -1 : 1));
    expect(await devices(forward.store)).toEqual(expected);
    expect(await devices(backward.store)).toEqual(expected);
  });

  it("keeps the earliest removal per member and device, by the member or an admin of its epoch", async () => {
    const phone = await generateDeviceKeys();
    const phoneProof = await proveDeviceKeys(TEST_PROJECT, "bob", phone);
    const anaLaptop = await proveDeviceKeys(TEST_PROJECT, TEST_CREATOR, await generateDeviceKeys());
    const removed = (store: GraphStore) =>
      store.run(
        "MATCH (d:Device), (r:DeviceRemoval) WHERE r.device = d.key AND r.member = d.member " +
          "RETURN d.key AS key, r.fromEpoch AS epoch",
      );
    const rotation = (epoch: number, admins: string[]) =>
      makeEvent(
        "KeyRotated",
        {
          epoch,
          keyId: KEY_ID,
          rotation: { epoch, keyId: KEY_ID, signer: SIGN_KEY },
          manifest: { epoch, keyId: KEY_ID, admins },
        },
        { ms: TEST_EPOCH_MS + epoch },
      );
    const base = [
      makeEvent(
        "MemberAdded",
        { member: "bob", name: "Bob", device: phoneProof },
        { author: "bob" },
      ),
      makeEvent("MemberAdded", { member: TEST_CREATOR, name: "Ana", device: anaLaptop }),
      makeEvent(
        "DeviceRemoved",
        { member: "bob", device: phoneProof.sign, fromEpoch: 3 },
        { author: "bob" },
      ),
      // The creator is no admin of epoch 2 until a KeyRotated says so.
      makeEvent("DeviceRemoved", { member: "bob", device: phoneProof.sign, fromEpoch: 2 }),
      // An outsider's removal is ignored, and a removal that names the device
      // under another member counts for nothing.
      makeEvent(
        "DeviceRemoved",
        { member: "bob", device: phoneProof.sign, fromEpoch: 1 },
        { author: "mallory" },
      ),
      makeEvent(
        "DeviceRemoved",
        { member: "mallory", device: phoneProof.sign, fromEpoch: 1 },
        { author: "mallory" },
      ),
      // An epoch-1 manifest that lists no device of the creator as admin.
      rotation(1, [phoneProof.sign]),
    ];
    const before = await setup(open);
    await before.projector.apply(base);
    expect(await removed(before.store)).toEqual([{ key: phoneProof.sign, epoch: 3 }]);
    const events = [...base, rotation(2, [anaLaptop.sign])];
    const forward = await setup(open);
    await forward.projector.apply(events);
    const backward = await setup(open);
    for (const event of [...events].reverse()) {
      await backward.projector.apply(event);
    }
    expect(await removed(forward.store)).toEqual([{ key: phoneProof.sign, epoch: 2 }]);
    expect(await removed(backward.store)).toEqual([{ key: phoneProof.sign, epoch: 2 }]);
    expect(await backward.projector.dump()).toBe(await forward.projector.dump());
  });

  it("records each claimed rotation by key ID and epoch, the same in either order", async () => {
    const body = (epoch: number) => ({
      epoch,
      keyId: KEY_ID,
      rotation: { epoch, keyId: KEY_ID, signer: SIGN_KEY },
      manifest: { epoch, keyId: KEY_ID },
    });
    const events = [
      makeEvent("KeyRotated", body(1), { ms: TEST_EPOCH_MS + 5 }),
      makeEvent("KeyRotated", body(1)),
      makeEvent("KeyRotated", body(5), { author: "mallory", ms: TEST_EPOCH_MS + 1 }),
    ];
    const rows = (store: GraphStore) =>
      store.run(
        "MATCH (k:KeyEpoch) RETURN k.keyId AS keyId, k.epoch AS epoch, k.at AS at, " +
          "k.author AS author, k.signer AS signer ORDER BY epoch",
      );
    const forward = await setup(open);
    await forward.projector.apply(events);
    const backward = await setup(open);
    await backward.projector.apply([...events].reverse());
    const expected = [
      { keyId: KEY_ID, epoch: 1, at: TEST_EPOCH_MS, author: TEST_CREATOR, signer: SIGN_KEY },
      { keyId: KEY_ID, epoch: 5, at: TEST_EPOCH_MS + 1, author: "mallory", signer: SIGN_KEY },
    ];
    expect(await rows(forward.store)).toEqual(expected);
    expect(await rows(backward.store)).toEqual(expected);
  });

  it("keeps the member name with the latest clock, even when it arrives first", async () => {
    const { store, projector } = await setup(open);
    await projector.apply(
      makeEvent(
        "MemberAdded",
        { member: "bob", name: "Robert" },
        { author: "bob", ms: TEST_EPOCH_MS + 1 },
      ),
    );
    await projector.apply(
      makeEvent("MemberAdded", { member: "bob", name: "Bob" }, { author: "bob" }),
    );
    expect(await store.run("MATCH (m:Member {key: 'bob'}) RETURN m.name AS name")).toEqual([
      { name: "Robert" },
    ]);
  });

  it("lets only the member or the project creator name a member, also after a rebuild", async () => {
    const { store, projector } = await setup(open);
    const byCreator = makeEvent("MemberAdded", { member: "bob", name: "Bob" });
    const byOther = makeEvent(
      "MemberAdded",
      { member: TEST_CREATOR, name: "renamed" },
      { author: "mallory", ms: TEST_EPOCH_MS + 1 },
    );
    // A newer-version rename, stored now and projected by a later rebuild.
    const byOtherLater = { ...byOther, v: 2, hlc: byOther.hlc.replace("000000-", "000001-") };
    const result = await projector.apply([byCreator, byOther, byOtherLater]);
    // Stored as history, with no effect.
    expect(result.outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "applied",
      "skipped",
    ]);
    const named = () =>
      store.run("MATCH (m:Member) WHERE m.name IS NOT NULL RETURN m.key AS key, m.name AS name");
    expect(await named()).toEqual([{ key: "bob", name: "Bob" }]);
    // A rebuild applies the same rule to every stored event, as v1 code
    // and, after an upgrade, v2 code would.
    await projector.rebuild();
    expect(await named()).toEqual([{ key: "bob", name: "Bob" }]);
  });

  it("adds a fact with its sources, entities, task, contradiction, scope, and estimate", async () => {
    const { projector } = await setup(open);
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
        scope: "project",
        estimate: true,
      },
      { agent: "claude" },
    );
    await projector.apply([task.event, other.event, fact.event]);
    const facts = await projector.facts();
    expect(facts.find((view) => view.id === fact.id)).toEqual({
      id: fact.id,
      text: "Rounding is per invoice",
      author: TEST_CREATOR,
      agent: "claude",
      at: TEST_EPOCH_MS,
      scope: "project",
      estimate: true,
      sources: [
        { kind: "command", ref: "npm test" },
        { kind: "url", ref: "https://example.com/tax" },
      ],
      about: ["rounding", "tax"],
      task: task.id,
      contradicts: [other.id],
      workItem: null,
      section: null,
      hlc: fact.event.hlc,
      sourceItems: [],
    });
    expect(facts.find((view) => view.id === other.id)).toMatchObject({
      scope: "private",
      estimate: false,
      agent: null,
    });
    expect((await projector.disagreements(TEST_EPOCH_MS)).contradictions).toEqual([
      { fact: fact.id, contradicts: other.id },
    ]);
  });

  it("records a decision that supersedes others, based on a fact, in a work item", async () => {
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
        supersedes: [old.id],
        basedOn: [fact.id],
        workItem: work.id,
      },
      { ms: TEST_EPOCH_MS + HOUR_MS },
    );
    await projector.apply([work.event, fact.event, old.event, next.event]);
    expect(
      await store.run(
        "MATCH (w:WorkItem)-[:DECIDED]->(d:Decision)-[:SUPERSEDES]->(o:Decision) " +
          "MATCH (d)-[:BASED_ON]->(f:Fact) MATCH (d)-[:BY]->(m:Member) " +
          "RETURN w.id AS work, o.id AS old, f.id AS fact, m.key AS author",
      ),
    ).toEqual([{ work: work.id, old: old.id, fact: fact.id, author: TEST_CREATOR }]);
    expect(await projector.currentDecisions()).toEqual([next.id]);
    const decisions = await projector.decisions();
    expect(decisions.find((view) => view.id === next.id)).toEqual({
      id: next.id,
      choice: "Use Stripe invoices",
      reason: "Stripe has it",
      author: TEST_CREATOR,
      at: TEST_EPOCH_MS + HOUR_MS,
      supersedes: [old.id],
      current: true,
      workItem: work.id,
      basedOn: [fact.id],
      basedOnSources: [],
      source: null,
      hlc: next.event.hlc,
    });
    expect(decisions.find((view) => view.id === old.id)?.current).toBe(false);
  });

  it("closes a work item, moving its open task, even when the close arrives first", async () => {
    const { store, projector } = await setup(open);
    const first = await makeEventWithId("WorkItemOpened", { title: "Billing v1", goal: "Ship" });
    const second = await makeEventWithId("WorkItemOpened", { title: "Billing v2" });
    const task = await makeEventWithId("TaskCreated", { title: "Retries", workItem: first.id });
    const close = makeEvent(
      "WorkItemClosed",
      { workItem: first.id, moves: [{ task: task.id, to: second.id }] },
      { ms: TEST_EPOCH_MS + HOUR_MS },
    );
    await projector.apply(close);
    await projector.apply([first.event, second.event, task.event]);
    expect(await projector.workItems()).toEqual(
      [
        {
          id: first.id,
          title: "Billing v1",
          goal: "Ship",
          status: "closed",
          opened: TEST_EPOCH_MS,
          closed: TEST_EPOCH_MS + HOUR_MS,
          continuedIn: [second.id],
          titleEvent: first.id,
          openedTitle: "Billing v1",
          author: TEST_CREATOR,
          source: null,
        },
        {
          id: second.id,
          title: "Billing v2",
          goal: null,
          status: "open",
          opened: TEST_EPOCH_MS,
          closed: null,
          continuedIn: [],
          titleEvent: second.id,
          openedTitle: "Billing v2",
          author: TEST_CREATOR,
          source: null,
        },
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    // The task left the closed work item; CONTINUED_IN keeps where it went.
    expect((await projector.tasks()).map((view) => view.workItem)).toEqual([second.id]);
    expect(
      await store.run(
        "MATCH (a:WorkItem {id: $first}) RETURN EXISTS { (a)-[:HAS]->(:Task) } AS has, " +
          "[(a)-[:CONTINUED_IN]->(b) | b.id] AS next",
        { first: first.id },
      ),
    ).toEqual([{ has: false, next: [second.id] }]);
  });

  it("keeps the earlier time when a work item is closed twice", async () => {
    const { projector } = await setup(open);
    const work = await makeEventWithId("WorkItemOpened", { title: "Billing" });
    await projector.apply(work.event);
    await projector.apply(
      makeEvent(
        "WorkItemClosed",
        { workItem: work.id, moves: [] },
        { author: "bob", ms: TEST_EPOCH_MS + 2 },
      ),
    );
    await projector.apply(
      makeEvent("WorkItemClosed", { workItem: work.id, moves: [] }, { ms: TEST_EPOCH_MS + 1 }),
    );
    expect((await projector.workItems())[0]?.closed).toBe(TEST_EPOCH_MS + 1);
  });

  it("keeps the task status with the latest clock, whatever the arrival order", async () => {
    const { projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    await projector.apply(task.event);
    expect((await projector.tasks())[0]?.status).toBe("todo");
    await projector.apply(
      makeEvent(
        "TaskStatusChanged",
        { task: task.id, status: "done" },
        { author: "bob", ms: TEST_EPOCH_MS + 2 },
      ),
    );
    await projector.apply(
      makeEvent(
        "TaskStatusChanged",
        { task: task.id, status: "blocked", note: "waiting on keys" },
        { ms: TEST_EPOCH_MS + 1 },
      ),
    );
    expect((await projector.tasks())[0]).toMatchObject({ status: "done", statusNote: null });
  });

  it("breaks a tie between equal clocks by event ID, whatever the arrival order", async () => {
    const { projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const changes = await Promise.all(
      (["done", "doing"] as const).map((status) =>
        makeEventWithId("TaskStatusChanged", { task: task.id, status }, { ms: TEST_EPOCH_MS + 5 }),
      ),
    );
    const [low, high] = changes.sort((a, b) => (a.id < b.id ? -1 : 1)) as [
      (typeof changes)[number],
      (typeof changes)[number],
    ];
    // The winner arrives first, in its own call.
    await projector.apply(high.event);
    await projector.apply([task.event, low.event]);
    expect((await projector.tasks())[0]?.status).toBe(high.event.body.status);
  });

  it("records claims, a release that arrives before its claim, and handoffs", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const claim = await makeEventWithId(
      "Claimed",
      { task: task.id, until: TEST_EPOCH_MS + HOUR_MS },
      { agent: "codex" },
    );
    await projector.apply(makeEvent("Released", { claim: claim.id }, { ms: TEST_EPOCH_MS + 10 }));
    await projector.apply([task.event, claim.event]);
    await projector.apply(
      makeEvent(
        "HandedOff",
        { task: task.id, done: "Profiled the lexer", remaining: "Rewrite the hot loop", to: "bob" },
        { ms: TEST_EPOCH_MS + 20 },
      ),
    );
    expect(
      await store.run(
        "MATCH (t:Task)-[c:CLAIMED_BY]->(m:Member) RETURN c.id AS id, c.agent AS agent, " +
          "c.released AS released, m.key AS member",
      ),
    ).toEqual([{ id: claim.id, agent: "codex", released: true, member: TEST_CREATOR }]);
    expect(
      await store.run(
        "MATCH (h:Handoff)-[:FOR]->(t:Task) MATCH (h)-[:TO]->(m:Member) " +
          "RETURN h.remaining AS remaining, t.id AS task, m.key AS to",
      ),
    ).toEqual([{ remaining: "Rewrite the hot loop", task: task.id, to: "bob" }]);
  });

  it("flags a fork of decisions, and clears it when a decision supersedes both", async () => {
    const { projector } = await setup(open);
    const old = await makeEventWithId("DecisionMade", { choice: "Postgres", reason: "Known" });
    const a = await makeEventWithId("DecisionMade", {
      choice: "SQLite",
      reason: "Local first",
      supersedes: [old.id],
    });
    const b = await makeEventWithId(
      "DecisionMade",
      { choice: "Relate", reason: "Graph queries", supersedes: [old.id] },
      { author: "bob" },
    );
    await projector.apply([old.event, a.event, b.event]);
    expect((await projector.disagreements(TEST_EPOCH_MS)).supersessionConflicts).toEqual([
      { decision: old.id, supersededBy: [a.id, b.id].sort() },
    ]);
    expect(await projector.currentDecisions()).toEqual([a.id, b.id].sort());

    const merged = await makeEventWithId(
      "DecisionMade",
      { choice: "Relate, embedded", reason: "Both points hold", supersedes: [a.id, b.id] },
      { ms: TEST_EPOCH_MS + 1 },
    );
    await projector.apply(merged.event);
    expect((await projector.disagreements(TEST_EPOCH_MS)).supersessionConflicts).toEqual([]);
    expect(await projector.currentDecisions()).toEqual([merged.id]);
  });

  it("flags live claims from two members, but not one member's two claims", async () => {
    const { projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const ana = await makeEventWithId("Claimed", { task: task.id, until: TEST_EPOCH_MS + HOUR_MS });
    const anaAgain = await makeEventWithId(
      "Claimed",
      { task: task.id, until: TEST_EPOCH_MS + 2 * HOUR_MS },
      { counter: 1 },
    );
    await projector.apply([task.event, ana.event, anaAgain.event]);
    expect((await projector.disagreements(TEST_EPOCH_MS + 1)).claimOverlaps).toEqual([]);

    const bob = await makeEventWithId(
      "Claimed",
      { task: task.id, until: TEST_EPOCH_MS + 2 * HOUR_MS },
      { author: "bob" },
    );
    await projector.apply(bob.event);
    const overlaps = (await projector.disagreements(TEST_EPOCH_MS + 1)).claimOverlaps;
    expect(overlaps.map((overlap) => overlap.claims.map((claim) => claim.claim))).toEqual([
      [ana.id, anaAgain.id, bob.id].sort(),
    ]);
    // Once every claim has ended, nothing overlaps.
    expect((await projector.disagreements(TEST_EPOCH_MS + 2 * HOUR_MS)).claimOverlaps).toEqual([]);
  });

  it("lets only the claim's member or the project creator release or retract it", async () => {
    const { projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const anaClaim = await makeEventWithId("Claimed", {
      task: task.id,
      until: TEST_EPOCH_MS + HOUR_MS,
    });
    const bobClaim = await makeEventWithId(
      "Claimed",
      { task: task.id, until: TEST_EPOCH_MS + HOUR_MS },
      { author: "bob" },
    );
    await projector.apply([task.event, anaClaim.event, bobClaim.event]);
    const overlapCount = async () =>
      (await projector.disagreements(TEST_EPOCH_MS + 1)).claimOverlaps.length;

    // Mallory can neither release nor retract Bob's claim.
    await projector.apply([
      makeEvent("Released", { claim: bobClaim.id }, { author: "mallory", ms: TEST_EPOCH_MS + 2 }),
      makeEvent(
        "Retracted",
        { target: bobClaim.id, targetKind: "Claimed", reason: "mine" },
        { author: "mallory", ms: TEST_EPOCH_MS + 3 },
      ),
    ]);
    expect(await overlapCount()).toBe(1);

    // Bob retracts his own claim.
    await projector.apply(
      makeEvent(
        "Retracted",
        { target: bobClaim.id, targetKind: "Claimed", reason: "claimed by mistake" },
        { author: "bob", ms: TEST_EPOCH_MS + 4 },
      ),
    );
    expect(await overlapCount()).toBe(0);
  });

  it("purges a retracted fact's text and hides it, in either arrival order", async () => {
    const first = await setup(open);
    const second = await setup(open);
    const fact = await makeEventWithId("FactAdded", {
      text: "The API key is in notes.md",
      sources: source("notes.md"),
    });
    const other = await makeEventWithId("FactAdded", {
      text: "Keys live in the vault",
      sources: source("vault.md"),
      contradicts: [fact.id],
    });
    const retraction = makeEvent(
      "Retracted",
      { target: fact.id, targetKind: "FactAdded", reason: "Should never have been shared" },
      { ms: TEST_EPOCH_MS + 1 },
    );
    await first.projector.apply([fact.event, other.event]);
    await first.projector.apply(retraction);
    await second.projector.apply(retraction);
    await second.projector.apply([other.event, fact.event]);

    for (const { store, projector } of [first, second]) {
      expect((await projector.facts()).map((view) => view.id)).toEqual([other.id]);
      expect((await projector.disagreements(TEST_EPOCH_MS)).contradictions).toEqual([]);
      expect(
        await store.run(
          "MATCH (f:Fact {id: $id}) RETURN f.text AS text, f.retracted AS retracted",
          {
            id: fact.id,
          },
        ),
      ).toEqual([{ text: null, retracted: true }]);
    }
    expect(await second.projector.dump()).toBe(await first.projector.dump());
  });

  it("ignores a retraction by someone who neither wrote the target nor created the project", async () => {
    const { projector } = await setup(open);
    const decision = await makeEventWithId(
      "DecisionMade",
      { choice: "Relate", reason: "Graphs" },
      { author: "bob" },
    );
    await projector.apply([
      decision.event,
      makeEvent(
        "Retracted",
        { target: decision.id, targetKind: "DecisionMade", reason: "no" },
        { author: "mallory" },
      ),
    ]);
    expect(await projector.currentDecisions()).toEqual([decision.id]);
  });

  it("hides nodes made only by a reference to an event that has not arrived", async () => {
    const { projector } = await setup(open);
    await projector.apply([
      makeEvent("FactAdded", {
        text: "Per invoice",
        sources: source("a.md"),
        contradicts: [OTHER_ID],
        task: "b".repeat(64),
      }),
      makeEvent("DecisionMade", { choice: "x", reason: "y", supersedes: ["c".repeat(64)] }),
      makeEvent("Claimed", { task: "d".repeat(64), until: TEST_EPOCH_MS + 1 }, { author: "bob" }),
      makeEvent("Claimed", { task: "d".repeat(64), until: TEST_EPOCH_MS + 1 }),
    ]);
    expect(await projector.facts()).toHaveLength(1);
    expect(await projector.tasks()).toEqual([]);
    expect((await projector.decisions())[0]?.supersedes).toEqual([]);
    expect(await projector.disagreements(TEST_EPOCH_MS)).toEqual({
      supersessionConflicts: [],
      claimOverlaps: [],
      contradictions: [],
    });
  });

  it("reports an outcome for each event, and applies the good ones", async () => {
    const { projector } = await setup(open);
    const good = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const otherProject = makeEvent("TaskCreated", { title: "x" }, { project: "other" });
    const invalid = { ...good.event, body: { title: "" } };
    const result = await projector.apply([invalid, good.event, otherProject, good.event]);
    expect(result.outcomes).toEqual([
      {
        status: "rejected",
        id: null,
        reason: "invalid event: body.title: must not be blank",
      },
      { status: "applied", id: good.id },
      {
        status: "rejected",
        id: await eventId(otherProject),
        reason: "the event belongs to another project",
      },
      { status: "duplicate", id: good.id },
    ]);
    expect((await projector.apply(good.event)).outcomes).toEqual([
      { status: "duplicate", id: good.id },
    ]);
  });

  it("stores an event of a newer version or unknown kind without projecting it", async () => {
    const { store, projector } = await setup(open);
    const base = makeEvent("TaskCreated", { title: "Parser speed" });
    const newer = { ...base, v: 2, extra: "a v2 field" };
    const unknownKind = { ...base, kind: "TaskEstimated", body: { hours: 3 } };
    const result = await projector.apply([newer, unknownKind]);
    expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["skipped", "skipped"]);
    expect(result.outcomes.map((outcome) => "reason" in outcome && outcome.reason)).toEqual([
      "schema version 2 is newer than this code",
      "event kind TaskEstimated is unknown to this code",
    ]);
    expect(await store.run("MATCH (e:Event) RETURN count(e) AS n")).toEqual([{ n: 2 }]);
    expect(await projector.tasks()).toEqual([]);
    expect((await projector.apply(newer)).outcomes[0]?.status).toBe("duplicate");
    const rebuilt = await projector.rebuild();
    expect(rebuilt.projected).toBe(0);
    expect(rebuilt.skipped.map((item) => item.reason).sort()).toEqual([
      "event kind TaskEstimated is unknown to this code",
      "schema version 2 is newer than this code",
    ]);
  });

  it("builds the same graph from copies of one event with different signatures", async () => {
    const event = makeEvent("TaskCreated", { title: "Parser speed" });
    const first = await setup(open);
    const second = await setup(open);
    await first.projector.apply({ ...event, sig: "sig-b" });
    await first.projector.apply({ ...event, sig: "sig-a" });
    await second.projector.apply([{ ...event, sig: "sig-a" }, event]);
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
    const [outcome] = (await projector.apply(broken)).outcomes;
    expect(outcome).toMatchObject({ status: "rejected" });
    expect(await projector.dump()).toBe(before);
  });

  it("rebuilds the same graph from the Event nodes", async () => {
    const { store, projector } = await setup(open);
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    const fact = await makeEventWithId("FactAdded", {
      text: "Lexer is hot",
      sources: source("profile.txt"),
    });
    await projector.apply([
      task.event,
      makeEvent("TaskStatusChanged", { task: task.id, status: "doing" }, { ms: TEST_EPOCH_MS + 1 }),
      fact.event,
      makeEvent(
        "Retracted",
        { target: fact.id, targetKind: "FactAdded", reason: "Wrong file" },
        { ms: TEST_EPOCH_MS + 2 },
      ),
    ]);
    const before = await projector.dump();
    await store.run("MATCH (t:Task) SET t.status = 'tampered'");
    expect(await projector.rebuild()).toEqual({ projected: 4, skipped: [] });
    expect(await projector.dump()).toBe(before);
  });
});

describe("Projector.open", () => {
  it("records the project and creator, and refuses to reopen the store with others", async () => {
    const store = nodeMemoryStore();
    await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
    await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
    await expect(
      Projector.open(store, { project: TEST_PROJECT, creator: "mallory" }),
    ).rejects.toBeInstanceOf(ProjectMismatchError);
    await expect(
      Projector.open(store, { project: "other", creator: TEST_CREATOR }),
    ).rejects.toBeInstanceOf(ProjectMismatchError);
    expect(await store.run("MATCH (p:Project) RETURN p.id AS id, p.creator AS creator")).toEqual([
      { id: TEST_PROJECT, creator: TEST_CREATOR },
    ]);
  });
});

describe("Projector.apply", () => {
  it("refuses a call with more events than the limit", async () => {
    const store = nodeMemoryStore();
    const projector = await Projector.open(store, {
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
      maxEventsPerCall: 2,
    });
    const events = [1, 2, 3].map((counter) =>
      makeEvent("TaskCreated", { title: "x" }, { counter }),
    );
    await expect(projector.apply(events)).rejects.toBeInstanceOf(TooManyEventsError);
    expect((await projector.apply(events.slice(0, 2))).outcomes).toHaveLength(2);
  });

  it("rolls back a failed call on the Node.js build", async () => {
    const store = nodeMemoryStore();
    let failing = false;
    const projector = await Projector.open(
      {
        run: store.run,
        transaction: (work) =>
          store.transaction(async (run) => {
            const result = await work(run);
            if (failing) {
              throw new Error("fail after the work");
            }
            return result;
          }),
      },
      { project: TEST_PROJECT, creator: TEST_CREATOR },
    );
    failing = true;
    await expect(
      projector.apply(makeEvent("TaskCreated", { title: "Parser speed" })),
    ).rejects.toThrow("fail after the work");
    expect(await store.run("MATCH (n) WHERE NOT n:Project RETURN count(n) AS n")).toEqual([
      { n: 0 },
    ]);
  });

  it("finishes a call that failed halfway on the WebAssembly build when applied again", async () => {
    const events = [];
    const task = await makeEventWithId("TaskCreated", { title: "Parser speed" });
    events.push(
      task.event,
      makeEvent("FactAdded", {
        text: "Lexer is hot",
        sources: [
          { kind: "file", ref: "a.txt" },
          { kind: "file", ref: "b.txt" },
        ],
        about: ["parser"],
        task: task.id,
      }),
      makeEvent("TaskStatusChanged", { task: task.id, status: "doing" }, { ms: TEST_EPOCH_MS + 1 }),
    );
    const clean = await setup(wasmMemoryStore);
    await clean.projector.apply(events);
    const expected = await clean.projector.dump();

    // Fail after a number of statements, for every cut point of the call.
    for (let failAfter = 1; failAfter < 25; failAfter++) {
      const store = wasmMemoryStore();
      // Opened first, so the store already records the project.
      const recovered = await Projector.open(store, {
        project: TEST_PROJECT,
        creator: TEST_CREATOR,
      });
      let statements = 0;
      const failing: GraphStore = {
        run: store.run,
        transaction: (work) =>
          store.transaction((run) =>
            work(async (cypher, params) => {
              statements += 1;
              if (statements > failAfter) {
                throw new Error("the worker stopped");
              }
              return run(cypher, params);
            }),
          ),
      };
      const projector = await Projector.open(failing, {
        project: TEST_PROJECT,
        creator: TEST_CREATOR,
      });
      // Count only the statements of the call, not of open.
      statements = 0;
      await projector.apply(events).catch(() => undefined);
      await recovered.apply(events);
      expect(await recovered.dump()).toBe(expected);
    }
  });

  it("serializes concurrent calls from two Projectors on one store", async () => {
    const store = nodeMemoryStore();
    const [one, two] = await Promise.all([setup(() => store), setup(() => store)]);
    const events = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        makeEventWithId("TaskCreated", { title: `Task ${index}` }, { counter: index }),
      ),
    );
    const results = await Promise.all(
      events.map(({ event }, index) => (index % 2 === 0 ? one : two).projector.apply(event)),
    );
    expect(results.flatMap((result) => result.outcomes.map((outcome) => outcome.status))).toEqual(
      events.map(() => "applied"),
    );
    expect(await store.run("MATCH (e:Event) RETURN count(e) AS n")).toEqual([{ n: 20 }]);
  });

  it("works with a GraphStore written as a class", async () => {
    const inner = nodeMemoryStore();
    class ClassStore implements GraphStore {
      readonly #inner = inner;
      run(cypher: string, params?: Parameters<GraphStore["run"]>[1]) {
        return this.#inner.run(cypher, params);
      }
      transaction<T>(work: Parameters<GraphStore["transaction"]>[0]) {
        return this.#inner.transaction(work) as Promise<T>;
      }
    }
    const projector = await Projector.open(new ClassStore(), {
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
    });
    await projector.apply(makeEvent("TaskCreated", { title: "Parser speed" }));
    expect(await projector.disagreements(TEST_EPOCH_MS)).toMatchObject({ claimOverlaps: [] });
    expect(await projector.currentDecisions()).toEqual([]);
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
