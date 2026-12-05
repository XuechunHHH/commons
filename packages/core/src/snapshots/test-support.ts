// Helpers for the snapshot tests. Excluded from the build.
//
// Devices sign with real Ed25519 keys from LLD-05's `generateDeviceKeys`,
// through crypto's exported detached sign and verify.

import {
  cryptoPrimitives,
  type DeviceKeys,
  deviceIdOf,
  generateDeviceKeys,
  generateProjectKey,
  projectKeyId,
  type SealedEnvelope,
  sealEnvelope,
} from "../crypto/index.js";
import { getSodium } from "../crypto/sodium.js";
import { type Event, eventIdText } from "../events.js";
import { memoryStorage } from "../storage/memory.js";
import type { SnapshotStorage } from "../storage/storage.js";
import { makeEventWithId, TEST_EPOCH_MS, TEST_PROJECT } from "../test-support.js";
import {
  type CurrentProjectKey,
  HOUR_MS,
  type ManifestSigner,
  type ManifestVerifier,
  type ProjectKeyFor,
  type VerifiedSnapshot,
  verifyChain,
  writeSnapshot,
} from "./manifest.js";
import { storeSealed } from "./records.js";
import { sealedEventLoader } from "./slider.js";

/** A device with Ed25519 keys and a manifest signer. */
export type TestDevice = { keys: DeviceKeys; device: string; signer: ManifestSigner };

/** A new device. */
export async function newDevice(): Promise<TestDevice> {
  const crypto = await cryptoPrimitives();
  const keys = await generateDeviceKeys();
  const device = await deviceIdOf(keys.sign.publicKey);
  return {
    keys,
    device,
    signer: {
      device,
      async sign(message) {
        // A ManifestSigner signs the bytes it is given; the manifest code
        // already puts its own context in front of them.
        const sodium = await getSodium();
        return crypto.toBase64Url(sodium.crypto_sign_detached(message, keys.sign.secretKey));
      },
    },
  };
}

/** A verifier that knows the given devices' public keys, and no others. */
export function verifierFor(...devices: TestDevice[]): ManifestVerifier {
  const keys = new Map(devices.map((d) => [d.device, d.keys.sign.publicKey]));
  return {
    async verify(device, message, sig) {
      const publicKey = keys.get(device);
      if (publicKey === undefined) {
        return false;
      }
      const crypto = await cryptoPrimitives();
      try {
        const sodium = await getSodium();
        return sodium.crypto_sign_verify_detached(crypto.fromBase64Url(sig), message, publicKey);
      } catch {
        return false;
      }
    },
  };
}

/** A project's keys: the current one, and a lookup by epoch and key ID. */
export type TestKeys = { current: CurrentProjectKey; projectKeyFor: ProjectKeyFor };

/** New project keys for `project`, one per epoch; the last epoch is current. */
export async function projectKeys(epochs = 1, project = TEST_PROJECT): Promise<TestKeys> {
  const byId = new Map<string, Uint8Array>();
  let current: CurrentProjectKey | undefined;
  for (let epoch = 0; epoch < epochs; epoch++) {
    const key = await generateProjectKey();
    byId.set(`${epoch}:${await projectKeyId(project, epoch, key)}`, key);
    current = { epoch, key };
  }
  return {
    current: current as CurrentProjectKey,
    projectKeyFor: (epoch, keyId) => byId.get(`${epoch}:${keyId}`),
  };
}

/** Seals one event as LLD-05 does, signed by `device`. */
export function sealEvent(
  event: Event,
  id: string,
  device: TestDevice,
  projectKey: CurrentProjectKey,
): Promise<SealedEnvelope> {
  return sealEnvelope({
    eventBytes: new TextEncoder().encode(eventIdText(event)),
    eventId: id,
    project: event.project,
    epoch: projectKey.epoch,
    author: event.author,
    signer: device.keys.sign,
    projectKey: projectKey.key,
  });
}

/** A stored event and its ID. */
export type HistoryEvent = { event: Event; id: string };

/**
 * A small project history over three hours: hour 0 adds a member, a fact,
 * and a decision; hour 1 adds a task and supersedes the decision; hour 2
 * claims the task and retracts the fact.
 */
export async function sampleHistory(): Promise<HistoryEvent[][]> {
  const member = await makeEventWithId("MemberAdded", { member: "ana", name: "Ana" });
  const fact = await makeEventWithId(
    "FactAdded",
    { text: "Stripe charges 2.9%", sources: [{ kind: "url", ref: "https://example.com/fees" }] },
    { ms: TEST_EPOCH_MS + 1 },
  );
  const decision = await makeEventWithId(
    "DecisionMade",
    { choice: "Use Stripe", reason: "Lowest fees", basedOn: [fact.id] },
    { ms: TEST_EPOCH_MS + 2 },
  );
  const task = await makeEventWithId(
    "TaskCreated",
    { title: "Wire up Stripe" },
    { ms: TEST_EPOCH_MS + HOUR_MS },
  );
  const next = await makeEventWithId(
    "DecisionMade",
    { choice: "Use Adyen", reason: "Better EU support", supersedes: [decision.id] },
    { ms: TEST_EPOCH_MS + HOUR_MS + 1 },
  );
  const claim = await makeEventWithId(
    "Claimed",
    { task: task.id, until: TEST_EPOCH_MS + 3 * HOUR_MS },
    { ms: TEST_EPOCH_MS + 2 * HOUR_MS },
  );
  const retraction = await makeEventWithId(
    "Retracted",
    { target: fact.id, targetKind: "FactAdded", reason: "Wrong rate" },
    { ms: TEST_EPOCH_MS + 2 * HOUR_MS + 1 },
  );
  return [
    [member, fact, decision],
    [task, next],
    [claim, retraction],
  ];
}

/** A project written over three hours by one device, with its chain verified. */
export type WrittenHistory = {
  storage: SnapshotStorage;
  hours: HistoryEvent[][];
  ids: string[];
  device: TestDevice;
  keys: TestKeys;
  verifier: ManifestVerifier;
  chain: VerifiedSnapshot[];
  lastHead: string;
};

/**
 * Seals and stores the sample history and writes one manifest per hour, as
 * a device would. Each hour is written 59 minutes in.
 */
export async function writeHistory(
  storage: SnapshotStorage = memoryStorage(),
): Promise<WrittenHistory> {
  const device = await newDevice();
  const keys = await projectKeys();
  const hours = await sampleHistory();
  const ids: string[] = [];
  let lastHead: string | null = null;
  for (const [hour, events] of hours.entries()) {
    for (const { event, id } of events) {
      await storeSealed(storage, await sealEvent(event, id, device, keys.current));
      ids.push(id);
    }
    const result = await writeSnapshot({
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS + hour * HOUR_MS + 59 * 60_000,
      eventIds: ids,
      signer: device.signer,
      projectKey: keys.current,
      projectKeyFor: keys.projectKeyFor,
      lastHead,
    });
    if (!result.written || result.latest === undefined) {
      throw new Error("the history did not write");
    }
    lastHead = result.latest.hash;
  }
  const verifier = verifierFor(device);
  const chain = await verifyChain({
    storage,
    project: TEST_PROJECT,
    device: device.device,
    verifier,
    projectKeyFor: keys.projectKeyFor,
  });
  return {
    storage,
    hours,
    ids,
    device,
    keys,
    verifier,
    chain,
    lastHead: lastHead as string,
  };
}

/** The event loader for a written history: opens envelopes with LLD-05. */
export function loaderFor(history: WrittenHistory) {
  return sealedEventLoader({
    storage: history.storage,
    project: TEST_PROJECT,
    projectKeyFor: history.keys.projectKeyFor,
    isAuthorDevice: (_author, device) => (device === history.device.device ? "device" : false),
  });
}
