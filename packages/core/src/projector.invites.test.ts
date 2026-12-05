// Invite spends (LLD-04): of several MemberAdded events one invite key
// signed, only the lowest event ID counts, whatever order a peer saw them in.

import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { compareCodeUnits } from "./canonical.js";
import { type ProvenDeviceKeys, proveDeviceKeys } from "./crypto/device-proof.js";
import { deviceIdOf, generateDeviceKeys } from "./crypto/keys.js";
import type { Event } from "./events.js";
import { GRAPH_VERSION, GraphVersionError, Projector } from "./projector.js";
import {
  makeEventWithId,
  nodeMemoryStore,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "./test-support.js";

const MEMBERS = ["m0", "m1", "m2", "m3"] as const;
let proofs: Map<string, ProvenDeviceKeys[]>;
let invites: string[];

beforeAll(async () => {
  proofs = new Map();
  for (const member of MEMBERS) {
    // Two devices each, so a member can also add a second device.
    proofs.set(member, [
      await proveDeviceKeys(TEST_PROJECT, member, await generateDeviceKeys()),
      await proveDeviceKeys(TEST_PROJECT, member, await generateDeviceKeys()),
    ]);
  }
  invites = [
    await deviceIdOf((await generateDeviceKeys()).sign.publicKey),
    await deviceIdOf((await generateDeviceKeys()).sign.publicKey),
  ];
});

const open = () =>
  Projector.open(nodeMemoryStore(), { project: TEST_PROJECT, creator: TEST_CREATOR });

const step = fc.record({
  member: fc.constantFrom(...MEMBERS),
  invite: fc.constantFrom(0, 1),
  ms: fc.integer({ min: 0, max: 5 }),
  name: fc.constantFrom("A", "B", "C"),
  k: fc.constantFrom("spend", "rename", "device"),
});

async function eventsOf(steps: (typeof step extends fc.Arbitrary<infer T> ? T : never)[]) {
  const made: { event: Event; id: string }[] = [];
  for (const { member, invite, ms, name, k } of steps) {
    const [first, second] = proofs.get(member) as ProvenDeviceKeys[];
    const options = { author: member, ms: TEST_EPOCH_MS + ms };
    if (k === "spend") {
      made.push(
        await makeEventWithId(
          "MemberAdded",
          { member, name, device: first, invite: invites[invite] as string },
          options,
        ),
      );
    } else if (k === "rename") {
      made.push(await makeEventWithId("MemberAdded", { member, name }, options));
    } else {
      made.push(
        await makeEventWithId(
          "DeviceAdded",
          { member, device: second as ProvenDeviceKeys },
          options,
        ),
      );
    }
  }
  return made;
}

async function project(events: readonly Event[], oneAtATime: boolean) {
  const projector = await open();
  if (oneAtATime) {
    for (const event of events) {
      await projector.apply(event);
    }
  } else {
    await projector.apply([...events]);
  }
  return projector;
}

describe("invite spends", () => {
  it("count only the lowest event ID of each invite, in any arrival order", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 8 }),
        fc.infiniteStream(fc.nat()),
        async (steps, random) => {
          const made = await eventsOf(steps);
          const events = made.map(({ event }) => event);
          // A reversed and a shuffled arrival, one event per call, so a
          // loser can arrive before or after its invite's winner.
          const shuffled = [...events]
            .map((event) => ({ event, key: random.next().value as number }))
            .sort((a, b) => a.key - b.key)
            .map(({ event }) => event);
          const a = await project([...events].reverse(), true);
          const b = await project(shuffled, true);
          const c = await project(events, false);
          const dump = await a.dump();
          expect(await b.dump()).toBe(dump);
          expect(await c.dump()).toBe(dump);
          await a.rebuild();
          expect(await a.dump()).toBe(dump);
          // A member a losing spend named has no name and no device from it.
          const winners = new Set<string>();
          for (const invite of invites) {
            const spends = made
              .filter(({ event }) => event.kind === "MemberAdded" && event.body.invite === invite)
              .sort((x, y) => compareCodeUnits(x.id, y.id));
            const winner = spends[0];
            if (winner !== undefined && winner.event.kind === "MemberAdded") {
              winners.add(winner.event.body.member);
            }
          }
          const named = new Set(
            made
              .filter(
                ({ event }) => event.kind === "MemberAdded" && event.body.invite === undefined,
              )
              .map(({ event }) => (event.kind === "MemberAdded" ? event.body.member : "")),
          );
          for (const member of await a.members()) {
            if (!winners.has(member.id) && !named.has(member.id)) {
              expect(member.name, member.id).toBeNull();
            }
          }
        },
      ),
      { numRuns: 40 },
    );
    // Each run builds three stores.
  }, 60_000);

  it("takes a losing spend's name and device back when a lower spend arrives", async () => {
    const projector = await open();
    const [low, high] = (
      await Promise.all(
        (["m0", "m1"] as const).map((member) =>
          makeEventWithId(
            "MemberAdded",
            {
              member,
              name: member.toUpperCase(),
              device: (proofs.get(member) as ProvenDeviceKeys[])[0] as ProvenDeviceKeys,
              invite: invites[0] as string,
            },
            { author: member },
          ),
        ),
      )
    ).sort((x, y) => compareCodeUnits(x.id, y.id)) as [
      { event: Event; id: string },
      { event: Event; id: string },
    ];
    await projector.apply(high.event);
    const loser = high.event.kind === "MemberAdded" ? high.event.body.member : "";
    const winner = low.event.kind === "MemberAdded" ? low.event.body.member : "";
    expect((await projector.members()).find((m) => m.id === loser)?.name).not.toBeNull();
    await projector.apply(low.event);
    const members = await projector.members();
    expect(members.find((m) => m.id === loser)?.name).toBeNull();
    expect(members.find((m) => m.id === winner)?.name).toBe(winner.toUpperCase());
  });

  it("refuses a store a newer graph version built, and reports a failed rebuild", async () => {
    const store = nodeMemoryStore();
    await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
    await store.run("MATCH (p:Project) SET p.graphVersion = $v", { v: GRAPH_VERSION + 1 });
    await expect(
      Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR }),
    ).rejects.toThrow(GraphVersionError);
    // An old graph whose stored event no longer hashes to its ID: the rebuild fails, named.
    const broken = nodeMemoryStore();
    const projector = await Projector.open(broken, {
      project: TEST_PROJECT,
      creator: TEST_CREATOR,
    });
    const { event } = await makeEventWithId("MemberAdded", { member: "bob", name: "Bob" });
    await projector.apply(event);
    await broken.run("MATCH (e:Event) SET e.json = replace(e.json, 'Bob', 'Eve')");
    await broken.run("MATCH (p:Project) REMOVE p.graphVersion");
    await expect(
      Projector.open(broken, { project: TEST_PROJECT, creator: TEST_CREATOR }),
    ).rejects.toThrow(/rebuilding it as version/);
  });

  it("rebuilds a store an older graph version built", async () => {
    const store = nodeMemoryStore();
    const projector = await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
    const { event } = await makeEventWithId("MemberAdded", { member: "bob", name: "Bob" });
    await projector.apply(event);
    // As version 1 left it: no claim nodes, and no version on the project.
    await store.run("MATCH (c:NameClaim) DETACH DELETE c");
    await store.run("MATCH (p:Project) REMOVE p.graphVersion");
    await Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
    expect(await store.run("MATCH (c:NameClaim) RETURN count(c) AS n")).toEqual([{ n: 1 }]);
    expect(await store.run("MATCH (p:Project) RETURN p.graphVersion AS v")).toEqual([
      { v: GRAPH_VERSION },
    ]);
  });
});
