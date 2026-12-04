import { describe, expect, it } from "vitest";
import { formatHlc } from "../clock.js";
import { type Event, eventId } from "../events.js";
import { memoryStorage } from "../storage/memory.js";
import { envelopeKey, keyRecordKey, type SnapshotStorage } from "../storage/storage.js";
import {
  openTestProjector,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "../test-support.js";
import { readStoredEvents } from "./export.js";
import { SHA256 } from "./hash.js";
import {
  HOUR_MS,
  type SnapshotEntry,
  SnapshotIntegrityError,
  verifyChain,
  writeSnapshot,
} from "./manifest.js";
import { retractKeyRecord, storeEnvelope, storeKeyRecord } from "./records.js";
import { diffSnapshots, type EventLoader, openSnapshot, UNREADABLE } from "./slider.js";
import { fakeSeal, fakeSigner, fakeVerifier, sampleHistory } from "./test-support.js";

const UTF8 = new TextEncoder();
const UTF8_DECODE = new TextDecoder();

// Stands in for LLD-05's envelope open: an event is readable only while its
// key record exists.
const loaderFor =
  (storage: SnapshotStorage): EventLoader =>
  async (id) => {
    if ((await storage.get(keyRecordKey(id))) === undefined) {
      return undefined;
    }
    const sealed = await storage.get(envelopeKey(id));
    return sealed === undefined ? undefined : JSON.parse(UTF8_DECODE.decode(sealed));
  };

async function writeHistory() {
  const storage = memoryStorage();
  const hours = await sampleHistory();
  const known: string[] = [];
  let lastHead: string | null = null;
  for (const [hour, events] of hours.entries()) {
    for (const { event, id } of events) {
      await storeEnvelope(storage, id, fakeSeal(event));
      await storeKeyRecord(storage, id, UTF8.encode("key"));
      known.push(id);
    }
    const written = await writeSnapshot({
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS + hour * HOUR_MS,
      eventIds: known,
      signer: fakeSigner("laptop"),
      hash: SHA256,
      lastHead,
    });
    lastHead = written.latest?.hash ?? null;
  }
  const chain = await verifyChain({
    storage,
    project: TEST_PROJECT,
    device: "laptop",
    hash: SHA256,
    verifier: fakeVerifier,
  });
  return { storage, hours, chain };
}

const at = (chain: SnapshotEntry[], index: number) => {
  const entry = chain[index];
  if (entry === undefined) {
    throw new Error(`no snapshot ${index}`);
  }
  return entry.manifest;
};

describe.each(STORE_BUILDS)("openSnapshot on $name", ({ open }) => {
  it("gives the same dump as replaying only the events up to that hour", async () => {
    const { storage, hours, chain } = await writeHistory();
    for (const [index] of chain.entries()) {
      const snapshot = await openSnapshot({
        storage,
        manifest: at(chain, index),
        hash: SHA256,
        loadEvent: loaderFor(storage),
        store: open(),
        creator: TEST_CREATOR,
      });
      const replay = await openTestProjector(open());
      const upTo: Event[] = hours.slice(0, index + 1).flatMap((h) => h.map((e) => e.event));
      await replay.apply(upTo);
      expect(await snapshot.projector.dump()).toBe(await replay.dump());
      expect(snapshot.applied).toHaveLength(upTo.length);
      expect(snapshot.unreadable).toEqual([]);
    }
  });
});

describe("openSnapshot", () => {
  it("shows the decision that was current at each hour", async () => {
    const { storage, hours, chain } = await writeHistory();
    const current = [];
    for (const [index] of chain.entries()) {
      const { projector } = await openSnapshot({
        storage,
        manifest: at(chain, index),
        hash: SHA256,
        loadEvent: loaderFor(storage),
        store: STORE_BUILDS[0].open(),
        creator: TEST_CREATOR,
      });
      current.push(await projector.currentDecisions());
    }
    const stripe = hours[0]?.[2]?.id;
    const adyen = hours[1]?.[1]?.id;
    expect(current).toEqual([[stripe], [adyen], [adyen]]);
  });

  it("lists retracted events as unreadable and builds the rest", async () => {
    const { storage, hours, chain } = await writeHistory();
    const fact = hours[0]?.[1];
    if (fact === undefined) {
      throw new Error("no fact");
    }
    await retractKeyRecord(storage, fact.id);
    const snapshot = await openSnapshot({
      storage,
      manifest: at(chain, 0),
      hash: SHA256,
      loadEvent: loaderFor(storage),
      store: STORE_BUILDS[0].open(),
      creator: TEST_CREATOR,
    });
    expect(snapshot.unreadable).toEqual([fact.id]);
    expect(snapshot.applied).toHaveLength(2);
    expect(await snapshot.projector.dump()).not.toContain("Stripe charges");
  });

  it("opens a snapshot holding an event of a newer version, stored but not projected", async () => {
    const storage = memoryStorage();
    const newer = {
      v: 2,
      kind: "TaskCreated",
      project: TEST_PROJECT,
      author: TEST_CREATOR,
      hlc: formatHlc({ ms: TEST_EPOCH_MS, counter: 0, member: TEST_CREATOR }),
      body: { title: "From the future", priority: "high" },
    };
    const id = await eventId(newer);
    await storeEnvelope(storage, id, UTF8.encode(JSON.stringify(newer)));
    await storeKeyRecord(storage, id, UTF8.encode("key"));
    const { latest } = await writeSnapshot({
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS,
      eventIds: [id],
      signer: fakeSigner("laptop"),
      hash: SHA256,
      lastHead: null,
    });
    if (latest === undefined) {
      throw new Error("no snapshot");
    }
    const store = STORE_BUILDS[0].open();
    const snapshot = await openSnapshot({
      storage,
      manifest: latest.manifest,
      hash: SHA256,
      loadEvent: loaderFor(storage),
      store,
      creator: TEST_CREATOR,
    });
    expect(snapshot.applied).toEqual([]);
    expect(snapshot.unreadable).toEqual([]);
    expect(await readStoredEvents(store)).toEqual([newer]);
  });

  it("rejects an event that does not hash to its ID", async () => {
    const { storage, hours, chain } = await writeHistory();
    const [member, fact] = hours[0] ?? [];
    if (member === undefined || fact === undefined) {
      throw new Error("no events");
    }
    await storage.put(envelopeKey(fact.id), fakeSeal(member.event));
    await expect(
      openSnapshot({
        storage,
        manifest: at(chain, 0),
        hash: SHA256,
        loadEvent: loaderFor(storage),
        store: STORE_BUILDS[0].open(),
        creator: TEST_CREATOR,
      }),
    ).rejects.toThrow(SnapshotIntegrityError);
  });
});

describe("diffSnapshots", () => {
  it("groups the events added between two hours by kind", async () => {
    const { storage, hours, chain } = await writeHistory();
    const diff = await diffSnapshots({
      storage,
      from: at(chain, 0),
      to: at(chain, 2),
      hash: SHA256,
      loadEvent: loaderFor(storage),
    });
    const ids = (hour: number, index: number) => hours[hour]?.[index]?.id;
    expect(diff.added).toEqual({
      TaskCreated: [ids(1, 0)],
      DecisionMade: [ids(1, 1)],
      Claimed: [ids(2, 0)],
      Retracted: [ids(2, 1)],
    });
    expect(diff.removed).toEqual({});
  });

  it("puts the events it cannot read in their own group, and diffs backwards too", async () => {
    const { storage, hours, chain } = await writeHistory();
    const task = hours[1]?.[0];
    if (task === undefined) {
      throw new Error("no task");
    }
    await retractKeyRecord(storage, task.id);
    const diff = await diffSnapshots({
      storage,
      from: at(chain, 1),
      to: at(chain, 0),
      hash: SHA256,
      loadEvent: loaderFor(storage),
    });
    expect(diff.added).toEqual({});
    expect(diff.removed[UNREADABLE]).toEqual([task.id]);
    expect(Object.values(diff.removed).flat()).toHaveLength(2);
  });

  it("refuses snapshots of two projects", async () => {
    const { storage, chain } = await writeHistory();
    await expect(
      diffSnapshots({
        storage,
        from: at(chain, 0),
        to: { ...at(chain, 1), project: "other" },
        hash: SHA256,
        loadEvent: loaderFor(storage),
      }),
    ).rejects.toThrow(SnapshotIntegrityError);
  });
});
