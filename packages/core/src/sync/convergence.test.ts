// Two peers that take the same envelopes in any order end with the same
// graph and the same stored records, wrong-kind retractions included
// (LLD-04: convergence is a core promise).

import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical.js";
import { formatHlc } from "../clock.js";
import { utf8 } from "../crypto/bytes.js";
import {
  newMember,
  newProject,
  type TestMember,
  type TestProject,
} from "../crypto/crypto.test-support.js";
import { type SealedEnvelope, sealEnvelope } from "../crypto/envelope.js";
import { type Event, eventId, parseEvent } from "../events.js";
import { Projector } from "../projector.js";
import { nodeMemoryStore } from "../test-support.js";
import {
  EventIntake,
  type EventSink,
  MAX_DEFERRED_RETRACTIONS_PER_AUTHOR,
  sealForSync,
} from "./intake.js";
import { ManifestChain, membershipAuthorizer } from "./membership.js";
import { MemorySyncStore } from "./store.js";

const NOW = Date.UTC(2026, 11, 4, 12);

let admin: TestMember;
let other: TestMember;
let project: TestProject;
let sealed: SealedEnvelope[];

function event(author: TestMember, kind: string, body: unknown, counter: number): Event {
  return parseEvent({
    v: 1,
    kind,
    project: project.project,
    author: author.memberId,
    hlc: formatHlc({ ms: NOW, counter, member: author.memberId }),
    body,
  });
}

const seal = (by: TestMember, value: Event) =>
  sealForSync(value, {
    project: project.project,
    epoch: 0,
    projectKey: project.keys.get(0) as Uint8Array,
    signer: by.keys.sign,
  });

beforeAll(async () => {
  admin = await newMember();
  other = await newMember();
  project = await newProject(admin, [other]);
  const task = event(admin, "TaskCreated", { title: "Parser" }, 0);
  const fact = event(
    admin,
    "FactAdded",
    { text: "x", sources: [{ kind: "file", ref: "a.md" }], scope: "project" },
    1,
  );
  const theirs = event(other, "TaskCreated", { title: "Theirs" }, 2);
  const targets = await Promise.all(
    [
      [admin, task],
      [admin, fact],
      [other, theirs],
    ].map(([by, value]) => seal(by as TestMember, value as Event)),
  );
  const [taskId, factId, theirsId] = targets.map((item) => item.envelope.eventId) as [
    string,
    string,
    string,
  ];
  const retract = (by: TestMember, target: string, targetKind: string, counter: number) =>
    seal(by, event(by, "Retracted", { target, targetKind, reason: "r" }, counter));
  sealed = [
    ...targets,
    // The creator, with the wrong kind: must change nothing, in any order.
    await retract(admin, factId, "TaskCreated", 3),
    // The other member, with the right kind, on their own task: counts.
    await retract(other, theirsId, "TaskCreated", 4),
    // The other member, on the creator's task: may not retract it.
    await retract(other, taskId, "TaskCreated", 5),
    // The other member, with the wrong kind on their own task.
    await retract(other, theirsId, "FactAdded", 6),
    // The creator, with the right kind.
    await retract(admin, taskId, "TaskCreated", 7),
  ];
});

// Seals any event, even one `parseEvent` refuses, as a peer could send it.
async function sealRaw(by: TestMember, value: Record<string, unknown>) {
  const raw = { v: 1, project: project.project, author: by.memberId, ...value };
  return sealEnvelope({
    eventBytes: utf8(canonicalJson(raw as never)),
    eventId: await eventId(raw as unknown as Event),
    project: project.project,
    epoch: 0,
    author: by.memberId,
    signer: by.keys.sign,
    projectKey: project.keys.get(0) as Uint8Array,
  });
}

interface PeerOptions {
  store?: MemorySyncStore;
  /** The graph to use, as after a restart. */
  reuse?: Projector;
  /** What this peer can open yet: the epoch key, and the other member's signature. */
  gates?: { key: boolean; signer: boolean };
  sink?: (projector: Projector) => EventSink;
  onError?: (error: unknown) => void;
}

async function peer(input: MemorySyncStore | PeerOptions = {}, reuse?: Projector) {
  const options: PeerOptions =
    input instanceof MemorySyncStore ? { store: input, ...(reuse ? { reuse } : {}) } : input;
  const store = options.store ?? new MemorySyncStore();
  const gates = options.gates ?? { key: true, signer: true };
  const chain = await ManifestChain.fromChain(project.project, [project.genesis]);
  const projector =
    options.reuse ??
    (await Projector.open(nodeMemoryStore(), {
      project: project.project,
      creator: admin.memberId,
    }));
  const intake = new EventIntake({
    project: project.project,
    creator: admin.memberId,
    sink: options.sink?.(projector) ?? projector,
    store,
    projectKeyFor: (epoch) => (gates.key ? project.keys.get(epoch) : undefined),
    authorize: (author, device, epoch) =>
      gates.signer || author !== other.memberId
        ? membershipAuthorizer(project.registry, chain)(author, device, epoch)
        : false,
    now: () => NOW,
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  return { projector, store, intake };
}

// What a peer shows and holds: visible items, and which events keep a key record.
async function state(p: Awaited<ReturnType<typeof peer>>) {
  const records: Record<string, string> = {};
  for (const item of sealed) {
    const id = item.envelope.eventId;
    const stored = await p.store.get(id);
    records[id] =
      stored === undefined ? "missing" : stored.keyRecord === undefined ? "retracted" : "kept";
  }
  return {
    tasks: (await p.projector.tasks()).map((task) => task.id),
    facts: (await p.projector.facts()).map((fact) => fact.id),
    records,
  };
}

describe("sync convergence", () => {
  it("ends with the same graph and records in any arrival order, wrong-kind retractions included", async () => {
    const indexes = [...sealed.keys()];
    const first = await peer();
    for (const item of sealed) {
      await first.intake.receive([item]);
    }
    const expected = await state(first);
    // The wrong-kind retractions change nothing; the right ones by an allowed author count.
    expect(Object.values(expected.records).filter((value) => value === "retracted")).toHaveLength(
      2,
    );
    expect(expected.facts).toHaveLength(1);
    expect(expected.tasks).toHaveLength(0);
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(indexes, { minLength: indexes.length }),
        async (order) => {
          const p = await peer();
          for (const index of order) {
            await p.intake.receive([sealed[index] as SealedEnvelope]);
          }
          expect(await state(p)).toEqual(expected);
        },
      ),
      { numRuns: 60 },
    );
  }, 120_000);

  // sealed[0] is the creator's task; sealed[7] the creator's right-kind retraction of it.
  it("holds a target sent without its key record as retracted when its retraction came first", async () => {
    const target = sealed[0] as SealedEnvelope;
    const retraction = sealed[7] as SealedEnvelope;
    const first = await peer();
    await first.intake.receive([target]);
    await first.intake.receive([retraction]);
    const late = await peer();
    await late.intake.receive([retraction]);
    const [outcome] = await late.intake.receive([{ envelope: target.envelope }]);
    expect(outcome).toMatchObject({ status: "stored", reason: "retracted" });
    const id = target.envelope.eventId;
    expect((await late.store.get(id))?.keyRecord).toBeUndefined();
    expect((await first.store.get(id))?.keyRecord).toBeUndefined();
  });

  it("tombstones at once on a store that cannot keep a deferral, so a restart keeps nothing", async () => {
    const store = new MemorySyncStore();
    Object.assign(store, {
      deferRetraction: undefined,
      deferredRetractions: undefined,
      clearDeferredRetractions: undefined,
    });
    const before = await peer(store);
    await before.intake.receive([sealed[7] as SealedEnvelope]);
    // A restart: a new intake on the same store and graph.
    const after = await peer(store, before.projector);
    await after.intake.receive([sealed[0] as SealedEnvelope]);
    const id = (sealed[0] as SealedEnvelope).envelope.eventId;
    expect(await store.isRetracted(id)).toBe(true);
    expect((await store.get(id))?.keyRecord).toBeUndefined();
    expect(await after.projector.tasks()).toEqual([]);
  });

  // What `state` says of the events at `indexes`, from a peer that took every event in order.
  async function inOrder(indexes: number[]) {
    const first = await peer();
    for (const item of sealed) {
      await first.intake.receive([item]);
    }
    const records = (await state(first)).records;
    return indexes.map((index) => records[(sealed[index] as SealedEnvelope).envelope.eventId]);
  }

  // sealed[2] is the other member's task; sealed[4] their right-kind and sealed[6] their wrong-kind retraction.
  for (const gate of ["key", "signer"] as const) {
    it(`decides retractions of a target held for a missing ${gate === "key" ? "epoch key" : "signer"} once it opens`, async () => {
      const gates = { key: true, signer: true };
      gates[gate] = false;
      const p = await peer({ gates });
      const order = [6, 2, 4];
      for (const index of order) {
        const [outcome] = await p.intake.receive([sealed[index] as SealedEnvelope]);
        expect(outcome?.status).toBe("held");
      }
      gates[gate] = true;
      await p.intake.retryHeld();
      expect(await p.store.held()).toEqual([]);
      const records = (await state(p)).records;
      expect(
        order.map((index) => records[(sealed[index] as SealedEnvelope).envelope.eventId]),
      ).toEqual(await inOrder(order));
      expect(records[(sealed[2] as SealedEnvelope).envelope.eventId]).toBe("retracted");
    });
  }

  it("keeps the key record of an unknown-kind target whose retraction came first", async () => {
    const target = await sealRaw(admin, {
      kind: "SomethingNewer",
      hlc: formatHlc({ ms: NOW, counter: 20, member: admin.memberId }),
      body: { anything: true },
    });
    const id = target.envelope.eventId;
    const retraction = await seal(
      admin,
      event(admin, "Retracted", { target: id, targetKind: "TaskCreated", reason: "r" }, 21),
    );
    const p = await peer();
    await p.intake.receive([retraction]);
    expect(await p.store.deferredRetractions(id)).toHaveLength(1);
    const [outcome] = await p.intake.receive([target]);
    expect(outcome?.status).toBe("applied");
    expect((await p.store.get(id))?.keyRecord).toBeDefined();
    expect(await p.store.deferredRetractions(id)).toEqual([]);
  });

  it("settles a waiting retraction on a target the graph already has", async () => {
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    // A graph restored with the task, and an empty store.
    const restored = await peer();
    await restored.intake.receive([target]);
    const p = await peer({ reuse: restored.projector });
    await p.intake.receive([sealed[7] as SealedEnvelope]);
    const [outcome] = await p.intake.receive([target]);
    expect(outcome?.status).toBe("duplicate");
    expect((await p.store.get(id))?.keyRecord).toBeUndefined();
    expect(await p.store.deferredRetractions(id)).toEqual([]);
  });

  it("drops the retractions waiting for a target that is refused", async () => {
    const target = await sealRaw(admin, {
      kind: "FactAdded",
      hlc: formatHlc({ ms: NOW, counter: 22, member: admin.memberId }),
      body: { text: "private", sources: [{ kind: "file", ref: "a.md" }] },
    });
    const id = target.envelope.eventId;
    const p = await peer();
    await p.intake.receive([
      await seal(
        admin,
        event(admin, "Retracted", { target: id, targetKind: "FactAdded", reason: "r" }, 23),
      ),
    ]);
    expect(await p.store.deferredRetractions(id)).toHaveLength(1);
    const [outcome] = await p.intake.receive([target]);
    expect(outcome).toMatchObject({ status: "refused", reason: "private facts are never synced" });
    expect(await p.store.deferredRetractions(id)).toEqual([]);
  });

  it("keeps one entry per author and kind, and none past an author's cap", async () => {
    const store = new MemorySyncStore();
    const p = await peer({ store });
    const missing = "f".repeat(64);
    const retract = (counter: number) =>
      seal(
        admin,
        event(
          admin,
          "Retracted",
          { target: missing, targetKind: "TaskCreated", reason: "r" },
          counter,
        ),
      );
    await p.intake.receive([await retract(30), await retract(31)]);
    expect(await store.deferredRetractions(missing)).toHaveLength(1);
    const full = new MemorySyncStore();
    Object.assign(full, {
      deferredRetractionCount: async () => MAX_DEFERRED_RETRACTIONS_PER_AUTHOR,
    });
    const capped = await peer({ store: full });
    await capped.intake.receive([await retract(32)]);
    expect(await full.deferredRetractions(missing)).toEqual([]);
  });

  it("refuses one envelope that Commons fails on, and goes on with the others", async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const p = await peer({
      onError: (error) => errors.push(error),
      sink: (projector) => ({
        apply: (input) => {
          calls += 1;
          if (calls === 1) {
            throw new TypeError("a bug");
          }
          return projector.apply(input);
        },
      }),
    });
    const outcomes = await p.intake.receive([
      sealed[0] as SealedEnvelope,
      sealed[1] as SealedEnvelope,
    ]);
    expect(outcomes.map((outcome) => [outcome.status, outcome.reason])).toEqual([
      ["refused", "Commons failed on it"],
      ["applied", undefined],
    ]);
    expect(outcomes[0]?.eventId).toBe((sealed[0] as SealedEnvelope).envelope.eventId);
    expect(errors).toHaveLength(1);
  });
});
