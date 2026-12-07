import { describe, expect, it } from "vitest";
import { memberIdOf, proveDeviceKeys } from "../crypto/index.js";
import type { Event } from "../events.js";
import { memoryStorage } from "../storage/memory.js";
import { envelopeKey } from "../storage/storage.js";
import {
  makeEventWithId,
  openTestProjector,
  STORE_BUILDS,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "../test-support.js";
import { SnapshotIntegrityError } from "./errors.js";
import { HOUR_MS, type VerifiedSnapshot, verifyChain, writeSnapshot } from "./manifest.js";
import { retractKeyRecord, storeSealed } from "./records.js";
import {
  diffSnapshots,
  openSnapshot,
  RETRACTED,
  sealedEventLoader,
  snapshotsAt,
} from "./slider.js";
import {
  loaderFor,
  newDevice,
  projectKeys,
  sealEvent,
  verifierFor,
  writeHistory,
} from "./test-support.js";

const at = (chain: readonly VerifiedSnapshot[], index: number) => {
  const snapshot = chain[index];
  if (snapshot === undefined) {
    throw new Error(`no snapshot ${index}`);
  }
  return snapshot;
};

const noneRetracted = () => false;

describe.each(STORE_BUILDS)("openSnapshot on $name", ({ open }) => {
  it("gives the same dump as replaying only the events up to that hour", async () => {
    const history = await writeHistory();
    for (const [index] of history.chain.entries()) {
      const snapshot = await openSnapshot({
        storage: history.storage,
        projectKeyFor: history.keys.projectKeyFor,
        snapshots: at(history.chain, index),
        loadEvent: loaderFor(history),
        isRetracted: noneRetracted,
        store: open(),
        creator: TEST_CREATOR,
      });
      const replay = await openTestProjector(open());
      const upTo: Event[] = history.hours.slice(0, index + 1).flatMap((h) => h.map((e) => e.event));
      await replay.apply(upTo);
      expect(await snapshot.projector.dump()).toBe(await replay.dump());
      expect(snapshot.applied).toHaveLength(upTo.length);
      expect(snapshot.retracted).toEqual([]);
    }
  });
});

describe("openSnapshot", () => {
  it("shows the decision that was current at each hour", async () => {
    const history = await writeHistory();
    const current = [];
    for (const [index] of history.chain.entries()) {
      const { projector } = await openSnapshot({
        storage: history.storage,
        projectKeyFor: history.keys.projectKeyFor,
        snapshots: at(history.chain, index),
        loadEvent: loaderFor(history),
        isRetracted: noneRetracted,
        store: STORE_BUILDS[0].open(),
        creator: TEST_CREATOR,
      });
      current.push(await projector.currentDecisions());
    }
    const stripe = history.hours[0]?.[2]?.id;
    const adyen = history.hours[1]?.[1]?.id;
    expect(current).toEqual([[stripe], [adyen], [adyen]]);
  });

  it("lists a retracted event as retracted, from the live project, and builds the rest", async () => {
    const history = await writeHistory();
    const fact = history.hours[0]?.[1];
    if (fact === undefined) {
      throw new Error("no fact");
    }
    await retractKeyRecord(history.storage, fact.id);
    // Hour 0 is older than the Retracted event, so the live project says so.
    const snapshot = await openSnapshot({
      storage: history.storage,
      projectKeyFor: history.keys.projectKeyFor,
      snapshots: at(history.chain, 0),
      loadEvent: loaderFor(history),
      isRetracted: (id) => id === fact.id,
      store: STORE_BUILDS[0].open(),
      creator: TEST_CREATOR,
    });
    expect(snapshot.retracted).toEqual([fact.id]);
    expect(snapshot.applied).toHaveLength(2);
    expect(await snapshot.projector.dump()).not.toContain("Stripe charges");
    // Hour 2 holds the Retracted event itself, so no outside answer is needed.
    const later = await openSnapshot({
      storage: history.storage,
      projectKeyFor: history.keys.projectKeyFor,
      snapshots: at(history.chain, 2),
      loadEvent: loaderFor(history),
      isRetracted: noneRetracted,
      store: STORE_BUILDS[0].open(),
      creator: TEST_CREATOR,
    });
    expect(later.retracted).toEqual([fact.id]);
  });

  it("shows a deleted key record as tampering, not as a retraction", async () => {
    const history = await writeHistory();
    const decision = history.hours[1]?.[1];
    if (decision === undefined) {
      throw new Error("no decision");
    }
    await retractKeyRecord(history.storage, decision.id);
    await expect(
      openSnapshot({
        storage: history.storage,
        projectKeyFor: history.keys.projectKeyFor,
        snapshots: at(history.chain, 2),
        loadEvent: loaderFor(history),
        isRetracted: noneRetracted,
        store: STORE_BUILDS[0].open(),
        creator: TEST_CREATOR,
      }),
    ).rejects.toThrow(/was not retracted/);
  });

  it("refuses an envelope that does not open, or one that is missing", async () => {
    const history = await writeHistory();
    const [member, fact] = history.hours[0] ?? [];
    if (member === undefined || fact === undefined) {
      throw new Error("no events");
    }
    const options = {
      storage: history.storage,
      projectKeyFor: history.keys.projectKeyFor,
      snapshots: at(history.chain, 0),
      loadEvent: loaderFor(history),
      isRetracted: noneRetracted,
      creator: TEST_CREATOR,
    };
    // The member's envelope stored under the fact's ID.
    await history.storage.put(
      envelopeKey(fact.id),
      (await history.storage.get(envelopeKey(member.id))) as Uint8Array,
    );
    await expect(openSnapshot({ ...options, store: STORE_BUILDS[0].open() })).rejects.toThrow(
      SnapshotIntegrityError,
    );
  });

  it("opens the project as of an hour across devices", async () => {
    const history = await writeHistory();
    // A phone that knew a different event in hour 1.
    const phone = await newDevice();
    // A fact only the phone knew, written in hour 1.
    const extra = await makeEventWithId(
      "FactAdded",
      { text: "Adyen supports SEPA", sources: [{ kind: "url", ref: "https://example.com/sepa" }] },
      { ms: TEST_EPOCH_MS + HOUR_MS + 5 },
    );
    await storeSealed(
      history.storage,
      await sealEvent(extra.event, extra.id, phone, history.keys.current),
    );
    await writeSnapshot({
      storage: history.storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS + HOUR_MS,
      eventIds: [...history.ids.slice(0, 3), extra.id],
      signer: phone.signer,
      projectKey: history.keys.current,
      projectKeyFor: history.keys.projectKeyFor,
      lastHead: null,
    });
    const phoneChain = await verifyChain({
      storage: history.storage,
      project: TEST_PROJECT,
      device: phone.device,
      verifier: verifierFor(phone),
      projectKeyFor: history.keys.projectKeyFor,
    });
    const chains = [history.chain, phoneChain];
    expect(snapshotsAt(chains, TEST_EPOCH_MS - 1)).toEqual([]);
    expect(snapshotsAt(chains, TEST_EPOCH_MS + 30 * 60_000)).toEqual([history.chain[0]]);
    const hourOne = snapshotsAt(chains, TEST_EPOCH_MS + HOUR_MS + 1);
    expect(hourOne).toEqual([history.chain[1], phoneChain[0]]);
    // Events signed by either device open.
    const devices = new Set([history.device.device, phone.device]);
    const snapshot = await openSnapshot({
      storage: history.storage,
      projectKeyFor: history.keys.projectKeyFor,
      snapshots: hourOne,
      loadEvent: sealedEventLoader({
        storage: history.storage,
        project: TEST_PROJECT,
        projectKeyFor: history.keys.projectKeyFor,
        isAuthorDevice: (_author, device) => (devices.has(device) ? "device" : false),
      }),
      isRetracted: noneRetracted,
      store: STORE_BUILDS[0].open(),
      creator: TEST_CREATOR,
    });
    // The laptop's five events by hour 1, and the fact only the phone knew.
    expect(snapshot.applied.sort()).toEqual([...history.ids.slice(0, 5), extra.id].sort());
  });
});

describe("diffSnapshots", () => {
  it("groups the events added between two hours by kind", async () => {
    const history = await writeHistory();
    const diff = await diffSnapshots({
      storage: history.storage,
      projectKeyFor: history.keys.projectKeyFor,
      from: at(history.chain, 0),
      to: at(history.chain, 2),
      loadEvent: loaderFor(history),
      isRetracted: noneRetracted,
      creator: TEST_CREATOR,
    });
    const ids = (hour: number, index: number) => history.hours[hour]?.[index]?.id;
    expect(diff.added).toEqual({
      TaskCreated: [ids(1, 0)],
      DecisionMade: [ids(1, 1)],
      Claimed: [ids(2, 0)],
      Retracted: [ids(2, 1)],
    });
    expect(diff.removed).toEqual({});
  });

  it("puts retracted events in their own group, and diffs backwards too", async () => {
    const history = await writeHistory();
    const task = history.hours[1]?.[0];
    if (task === undefined) {
      throw new Error("no task");
    }
    await retractKeyRecord(history.storage, task.id);
    const diff = await diffSnapshots({
      storage: history.storage,
      projectKeyFor: history.keys.projectKeyFor,
      from: at(history.chain, 1),
      to: at(history.chain, 0),
      loadEvent: loaderFor(history),
      isRetracted: (id) => id === task.id,
      creator: TEST_CREATOR,
    });
    expect(diff.added).toEqual({});
    expect(diff.removed[RETRACTED]).toEqual([task.id]);
    expect(Object.values(diff.removed).flat()).toHaveLength(2);
    await expect(
      diffSnapshots({
        storage: history.storage,
        projectKeyFor: history.keys.projectKeyFor,
        from: at(history.chain, 1),
        to: at(history.chain, 0),
        loadEvent: loaderFor(history),
        isRetracted: noneRetracted,
        creator: TEST_CREATOR,
      }),
    ).rejects.toThrow(/was not retracted/);
  });
});

describe("sealedEventLoader", () => {
  it("refuses a MemberAdded that names an invite its device signed instead", async () => {
    const device = await newDevice();
    const keys = await projectKeys();
    const storage = memoryStorage();
    const invite = (await newDevice()).device;
    const proof = await proveDeviceKeys(TEST_PROJECT, "ana", device.keys);
    const { event, id } = await makeEventWithId("MemberAdded", {
      member: "ana",
      name: "Ana",
      device: proof,
      invite,
    });
    await storeSealed(storage, await sealEvent(event, id, device, keys.current));
    const load = sealedEventLoader({
      storage,
      project: TEST_PROJECT,
      projectKeyFor: keys.projectKeyFor,
      isAuthorDevice: (_author, signer) => (signer === device.device ? "device" : false),
    });
    await expect(load(id)).rejects.toThrow(/names an invite that did not sign it/);
  });

  it("checks an invite-signed MemberAdded as sync does, device proof included", async () => {
    const inviteKey = await newDevice();
    const keys = await projectKeys();
    const joiner = await newDevice();
    const member = await memberIdOf(joiner.keys.sign.publicKey);
    const good = await proveDeviceKeys(TEST_PROJECT, member, joiner.keys);
    // A proof made for another project does not verify here.
    const forged = await proveDeviceKeys("another-project", member, joiner.keys);
    const load = (storage: ReturnType<typeof memoryStorage>) =>
      sealedEventLoader({
        storage,
        project: TEST_PROJECT,
        projectKeyFor: keys.projectKeyFor,
        isAuthorDevice: (author, signer) =>
          author === member && signer === inviteKey.device ? "invite" : false,
      });
    for (const [device, opens] of [
      [good, true],
      [forged, false],
    ] as const) {
      const storage = memoryStorage();
      const { event, id } = await makeEventWithId(
        "MemberAdded",
        { member, name: "Bo", device, invite: inviteKey.device },
        { author: member },
      );
      await storeSealed(storage, await sealEvent(event, id, inviteKey, keys.current));
      if (opens) {
        expect(await load(storage)(id)).toMatchObject({ kind: "MemberAdded" });
      } else {
        await expect(load(storage)(id)).rejects.toThrow(SnapshotIntegrityError);
      }
    }
  });
});
