// Two peers that take the same envelopes in any order end with the same
// graph and the same stored records, wrong-kind retractions included
// (LLD-04: convergence is a core promise).

import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { formatHlc } from "../clock.js";
import {
  newMember,
  newProject,
  type TestMember,
  type TestProject,
} from "../crypto/crypto.test-support.js";
import type { SealedEnvelope } from "../crypto/envelope.js";
import { type Event, parseEvent } from "../events.js";
import { Projector } from "../projector.js";
import { nodeMemoryStore } from "../test-support.js";
import { EventIntake, sealForSync } from "./intake.js";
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

async function peer(store: MemorySyncStore = new MemorySyncStore(), reuse?: Projector) {
  const chain = await ManifestChain.fromChain(project.project, [project.genesis]);
  const projector =
    reuse ??
    (await Projector.open(nodeMemoryStore(), {
      project: project.project,
      creator: admin.memberId,
    }));
  const intake = new EventIntake({
    project: project.project,
    creator: admin.memberId,
    sink: projector,
    store,
    projectKeyFor: (epoch) => project.keys.get(epoch),
    authorize: membershipAuthorizer(project.registry, chain),
    now: () => NOW,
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
});
