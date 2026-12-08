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
  failReplay,
  MAX_DEFERRED_RETRACTIONS_PER_AUTHOR,
  ReplayError,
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
  onError?: (error: unknown, eventId: string | null) => void;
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

  const retractMissing = (counter: number, target = "f".repeat(64)) =>
    seal(
      admin,
      event(admin, "Retracted", { target, targetKind: "TaskCreated", reason: "r" }, counter),
    );

  it("keeps one entry per author and kind, and none in the store past an author's cap", async () => {
    const missing = "f".repeat(64);
    const store = new MemorySyncStore();
    const p = await peer({ store });
    await p.intake.receive([await retractMissing(30), await retractMissing(31)]);
    expect(await store.deferredRetractions(missing)).toHaveLength(1);
    const atCap = async (count: number) => {
      const full = new MemorySyncStore();
      Object.assign(full, { deferredRetractionCount: async () => count });
      const q = await peer({ store: full });
      await q.intake.receive([await retractMissing(32)]);
      return {
        waiting: (await full.deferredRetractions(missing)).length,
        tombstoned: await full.isRetracted(missing),
      };
    };
    // One under the cap it still waits; at the cap the creator's retraction fails closed.
    expect(await atCap(MAX_DEFERRED_RETRACTIONS_PER_AUTHOR - 1)).toEqual({
      waiting: 1,
      tombstoned: false,
    });
    // At the cap it waits only as the graph's Retraction node.
    expect(await atCap(MAX_DEFERRED_RETRACTIONS_PER_AUTHOR)).toEqual({
      waiting: 0,
      tombstoned: false,
    });
  });

  it("marks one envelope Commons fails on as failed, stores nothing of it, and goes on", async () => {
    const reported: (string | null)[] = [];
    let calls = 0;
    const p = await peer({
      onError: (_error, id) => reported.push(id),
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
    const first = sealed[0] as SealedEnvelope;
    const outcomes = await p.intake.receive([first, sealed[1] as SealedEnvelope]);
    expect(outcomes.map((outcome) => [outcome.status, outcome.reason])).toEqual([
      ["failed", "Commons failed on it"],
      ["applied", undefined],
    ]);
    expect(reported).toEqual([first.envelope.eventId]);
    expect(await p.store.get(first.envelope.eventId)).toBeUndefined();
    // Sync sends it again, and it is taken in.
    expect((await p.intake.receive([first]))[0]?.status).toBe("applied");
  });

  it("never leaves an envelope stored but neither applied nor held when a store write fails", async () => {
    const store = new MemorySyncStore();
    const put = store.put.bind(store);
    let fail = true;
    Object.assign(store, {
      put: async (item: Parameters<MemorySyncStore["put"]>[0]) => {
        if (fail) {
          fail = false;
          throw new Error("disk full");
        }
        return put(item);
      },
    });
    const gates = { key: false, signer: true };
    const p = await peer({ store, gates, onError: () => {} });
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    // Held for a missing key: the hold is written, the put fails.
    expect((await p.intake.receive([target]))[0]?.status).toBe("failed");
    expect(await store.get(id)).toBeUndefined();
    // `retryHeld` drops the held ID with nothing behind it; sync sends it again.
    await p.intake.retryHeld();
    expect(await store.held()).toEqual([]);
    expect((await p.intake.receive([target]))[0]?.status).toBe("held");
    gates.key = true;
    expect((await p.intake.retryHeld())[0]?.status).toBe("applied");
  });

  it("reports a held envelope that fails on retry as held, once", async () => {
    const reported: (string | null)[] = [];
    let throwing = false;
    const gates = { key: false, signer: true };
    const p = await peer({
      gates,
      onError: (_error, id) => reported.push(id),
      sink: (projector) => ({
        apply: (input) => {
          if (throwing) {
            throw new TypeError("a bug");
          }
          return projector.apply(input);
        },
      }),
    });
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    expect((await p.intake.receive([target]))[0]?.status).toBe("held");
    gates.key = true;
    throwing = true;
    for (let pass = 0; pass < 2; pass++) {
      expect(await p.intake.retryHeld()).toEqual([
        { eventId: id, status: "held", reason: "Commons failed on it" },
      ]);
    }
    expect(await p.store.held()).toEqual([id]);
    expect(reported).toEqual([id]);
    throwing = false;
    expect((await p.intake.retryHeld())[0]?.status).toBe("applied");
  });

  it("still deletes the target's key record when a retraction failed after the graph took it", async () => {
    const store = new MemorySyncStore();
    const retract = store.retract.bind(store);
    let fail = true;
    Object.assign(store, {
      retract: async (id: string) => {
        if (fail) {
          fail = false;
          throw new Error("disk full");
        }
        return retract(id);
      },
    });
    const p = await peer({ store, onError: () => {} });
    const target = sealed[0] as SealedEnvelope;
    const retraction = sealed[7] as SealedEnvelope;
    await p.intake.receive([target]);
    expect((await p.intake.receive([retraction]))[0]?.status).toBe("failed");
    // Sync sends it again; the graph already has it.
    expect((await p.intake.receive([retraction]))[0]?.status).toBe("duplicate");
    expect((await store.get(target.envelope.eventId))?.keyRecord).toBeUndefined();
  });

  it("keeps waiting retractions when deleting the key record fails, so a retry deletes it", async () => {
    const store = new MemorySyncStore();
    const retract = store.retract.bind(store);
    let fail = true;
    Object.assign(store, {
      retract: async (id: string) => {
        if (fail) {
          fail = false;
          throw new Error("disk full");
        }
        return retract(id);
      },
    });
    const p = await peer({ store, onError: () => {} });
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    await p.intake.receive([sealed[7] as SealedEnvelope]);
    expect((await p.intake.receive([target]))[0]?.status).toBe("failed");
    expect(await store.deferredRetractions(id)).toHaveLength(1);
    expect((await p.intake.receive([target]))[0]?.status).toBe("duplicate");
    expect((await store.get(id))?.keyRecord).toBeUndefined();
    expect(await store.deferredRetractions(id)).toEqual([]);
  });

  it("drops waiting retractions only for a refusal of the event itself, never for a forgery", async () => {
    // The graph rejects the target.
    const rejected = sealed[0] as SealedEnvelope;
    const rejecting = await peer({
      sink: () => ({ apply: async () => ({ outcomes: [{ status: "rejected" }] }) as never }),
    });
    await rejecting.intake.receive([sealed[7] as SealedEnvelope]);
    expect((await rejecting.intake.receive([rejected]))[0]?.reason).toBe(
      "the graph rejected the event",
    );
    expect(await rejecting.store.deferredRetractions(rejected.envelope.eventId)).toEqual([]);

    // (A MemberAdded naming an invite that did not sign it fails verification
    // first, in crypto, so that refusal keeps waiting entries too.)

    // A forged copy of the target does not verify: the real one's retraction keeps waiting.
    const forger = await peer();
    await forger.intake.receive([sealed[7] as SealedEnvelope]);
    const forged = {
      envelope: { ...rejected.envelope, sig: "A".repeat(86) },
      keyRecord: rejected.keyRecord,
    };
    expect((await forger.intake.receive([forged]))[0]?.reason).toBe("does not verify");
    expect(await forger.store.deferredRetractions(rejected.envelope.eventId)).toHaveLength(1);
    await forger.intake.receive([rejected]);
    expect((await forger.store.get(rejected.envelope.eventId))?.keyRecord).toBeUndefined();
  });

  // A store whose author counts are all at the cap.
  const fullStore = () => {
    const store = new MemorySyncStore();
    Object.assign(store, {
      deferredRetractionCount: async () => MAX_DEFERRED_RETRACTIONS_PER_AUTHOR,
    });
    return store;
  };

  for (const order of [
    [4, 2],
    [2, 4],
  ]) {
    it(`decides a member's retraction past the cap from the graph, with its target in one batch (${order.join(", ")})`, async () => {
      const target = sealed[2] as SealedEnvelope;
      const retraction = sealed[4] as SealedEnvelope;
      const store = fullStore();
      const p = await peer({ store });
      const outcomes = await p.intake.receive(
        order.map((index) => sealed[index] as SealedEnvelope),
      );
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["applied", "applied"]);
      expect((await store.get(target.envelope.eventId))?.keyRecord).toBeUndefined();
      expect(await store.get(retraction.envelope.eventId)).toBeDefined();
      expect(await store.deferredRetractions(target.envelope.eventId)).toEqual([]);
    });
  }

  it("takes in past-cap retractions of targets that never arrive once each, with no retry", async () => {
    const store = fullStore();
    const p = await peer({ store });
    const made = await Promise.all(
      Array.from({ length: 1000 }, (_, index) =>
        retractMissing(1000 + index, index.toString(16).padStart(64, "0")),
      ),
    );
    const outcomes = await p.intake.receive(made);
    expect(new Set(outcomes.map((outcome) => outcome.status))).toEqual(new Set(["applied"]));
    expect(outcomes).toHaveLength(1000);
    // Stored and counted like any event: sync never asks for them again.
    expect(await store.list()).toHaveLength(1000);
    expect(await store.held()).toEqual([]);
    expect(await p.intake.retryHeld()).toEqual([]);
    expect(
      (await p.intake.receive([made[0] as SealedEnvelope])).map((outcome) => outcome.status),
    ).toEqual(["duplicate"]);
  }, 120_000);

  it("keeps each held event's outcome when the store fails on one of them", async () => {
    const store = new MemorySyncStore();
    const gates = { key: false, signer: true };
    const p = await peer({ store, gates, onError: () => {} });
    const [a, b] = [sealed[0] as SealedEnvelope, sealed[1] as SealedEnvelope];
    await p.intake.receive([a, b]);
    const get = store.get.bind(store);
    let fail = true;
    Object.assign(store, {
      get: async (id: string) => {
        if (fail && id === a.envelope.eventId) {
          fail = false;
          throw new Error("disk");
        }
        return get(id);
      },
    });
    gates.key = true;
    const outcomes = await p.intake.retryHeld();
    expect(outcomes.map((outcome) => [outcome.eventId, outcome.status])).toEqual([
      [a.envelope.eventId, "held"],
      [b.envelope.eventId, "applied"],
    ]);
    expect((await p.intake.retryHeld())[0]?.status).toBe("applied");
  });

  it("drops the retractions waiting for a target that arrives already retracted", async () => {
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    const store = new MemorySyncStore();
    const p = await peer({ store });
    await p.intake.receive([await retractMissing(50, id)]);
    expect(await store.deferredRetractions(id)).toHaveLength(1);
    await store.retract(id);
    expect((await p.intake.receive([target]))[0]).toMatchObject({ status: "stored" });
    expect(await store.deferredRetractions(id)).toEqual([]);
    expect(await store.deferredRetractionCount(admin.memberId)).toBe(0);
  });

  it("tombstones a keyless target its retraction waits for, so a late key record is refused", async () => {
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    const store = new MemorySyncStore();
    const p = await peer({ store });
    await p.intake.receive([sealed[7] as SealedEnvelope]);
    await p.intake.receive([{ envelope: target.envelope }]);
    expect(await store.isRetracted(id)).toBe(true);
    expect(await store.deferredRetractions(id)).toEqual([]);
    await p.intake.receive([target]);
    expect((await store.get(id))?.keyRecord).toBeUndefined();
  });

  it("never tombstones a keyless envelope without a retraction that may take it back", async () => {
    // The creator's task, with a retraction waiting from a member who did
    // not write it, which the graph never counts.
    const target = sealed[0] as SealedEnvelope;
    const id = target.envelope.eventId;
    const store = new MemorySyncStore();
    const p = await peer({ store });
    // sealed[5]: the other member retracting the creator's task.
    await p.intake.receive([sealed[5] as SealedEnvelope]);
    // A relay that lost or withheld the key record.
    expect((await p.intake.receive([{ envelope: target.envelope }]))[0]).toMatchObject({
      status: "refused",
      reason: "no key record",
    });
    expect(await store.isRetracted(id)).toBe(false);
    // A forged keyless copy with an allowed retraction waiting: not verified, not tombstoned.
    await p.intake.receive([sealed[7] as SealedEnvelope]);
    const forged = { ...target.envelope, sig: "A".repeat(86) };
    expect((await p.intake.receive([{ envelope: forged }]))[0]?.status).toBe("refused");
    expect(await store.isRetracted(id)).toBe(false);
    // The real event with its key record still arrives, and the creator's retraction decides it.
    expect((await p.intake.receive([target]))[0]?.status).toBe("applied");
    expect((await store.get(id))?.keyRecord).toBeUndefined();
  });

  it("names the held event in a replay that fails through retryHeld", async () => {
    let throwing = false;
    const gates = { key: false, signer: true };
    const p = await peer({
      gates,
      onError: failReplay,
      sink: (projector) => ({
        apply: async (input) => {
          if (throwing) {
            throw new TypeError("could not read: SECRET TEXT");
          }
          return projector.apply(input);
        },
      }),
    });
    const target = sealed[0] as SealedEnvelope;
    await p.intake.receive([target]);
    gates.key = true;
    throwing = true;
    const failure = await p.intake.retryHeld().catch((error: unknown) => error);
    expect((failure as ReplayError).message).toBe(
      `Commons could not rebuild this project's members from stored event ${target.envelope.eventId} (TypeError).`,
    );
    // Rethrown unchanged when it passes `onError` again on its way out of `receive`.
    expect(() => failReplay(failure, null)).toThrow((failure as ReplayError).message);
  });

  it("stops a startup replay with an error that names only the event and the error's name", async () => {
    const p = await peer({
      onError: failReplay,
      sink: () => ({
        apply: async () => {
          throw new TypeError("could not read: SECRET TEXT");
        },
      }),
    });
    const first = sealed[0] as SealedEnvelope;
    const failure = await p.intake.receive([first]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ReplayError);
    expect((failure as ReplayError).message).toBe(
      `Commons could not rebuild this project's members from stored event ${first.envelope.eventId} (TypeError).`,
    );
  });
});
