import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical.js";
import { memoryStorage } from "../storage/memory.js";
import { envelopeKey, headKey, keyRecordKey, type SnapshotStorage } from "../storage/storage.js";
import { TEST_EPOCH_MS, TEST_PROJECT } from "../test-support.js";
import { type HashFunction, SHA256, toHex } from "./hash.js";
import {
  encodeManifest,
  HOUR_MS,
  hourOf,
  listDevices,
  loadManifest,
  type Manifest,
  manifestSigningBytes,
  readHead,
  SnapshotIntegrityError,
  SnapshotWriteError,
  verifyChain,
  writeSnapshot,
} from "./manifest.js";
import { merkleRoot } from "./merkle.js";
import { retractKeyRecord, storeEnvelope, storeKeyRecord } from "./records.js";
import { fakeSeal, fakeSigner, fakeVerifier, sampleHistory } from "./test-support.js";

const DEVICE = "laptop";
const UTF8 = new TextEncoder();
const signer = fakeSigner(DEVICE);

// Writes one manifest per hour of the sample history, with each hour's
// envelopes and key records, and returns the storage and the event IDs.
async function writeHistory(storage: SnapshotStorage = memoryStorage()) {
  const hours = await sampleHistory();
  const known: string[] = [];
  let lastHead: string | null = null;
  for (const [hour, events] of hours.entries()) {
    for (const { event, id } of events) {
      await storeEnvelope(storage, id, fakeSeal(event));
      await storeKeyRecord(storage, id, UTF8.encode(`key for ${id}`));
      known.push(id);
    }
    const result = await writeSnapshot({
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS + hour * HOUR_MS + 59 * 60_000,
      eventIds: known,
      signer,
      hash: SHA256,
      lastHead,
    });
    expect(result.written).toBe(true);
    lastHead = result.latest?.hash ?? null;
  }
  return { storage, hours, ids: known, lastHead };
}

const verify = (
  storage: SnapshotStorage,
  options: { checkEventIds?: boolean; knownHead?: string } = {},
) =>
  verifyChain({
    storage,
    project: TEST_PROJECT,
    device: DEVICE,
    hash: SHA256,
    verifier: fakeVerifier,
    ...options,
  });

// Overwrites the manifest stored under `hash` with other bytes.
async function overwrite(storage: SnapshotStorage, hash: string, manifest: Manifest) {
  await storage.put(`manifests/${hash}`, encodeManifest(manifest));
}

describe("hourOf", () => {
  it("floors to the UTC hour", () => {
    expect(hourOf(Date.UTC(2026, 11, 4, 13, 59, 59, 999))).toBe("2026-12-04T13:00:00Z");
    expect(hourOf(Date.UTC(2026, 11, 4, 14))).toBe("2026-12-04T14:00:00Z");
    expect(() => hourOf(Number.NaN)).toThrow(RangeError);
  });
});

describe("writeSnapshot and verifyChain", () => {
  it("writes a linked, signed manifest per hour that verifies", async () => {
    const { storage, ids } = await writeHistory();
    const chain = await verify(storage);
    expect(chain.map((entry) => entry.manifest.at)).toEqual([
      "2026-12-04T00:00:00Z",
      "2026-12-04T01:00:00Z",
      "2026-12-04T02:00:00Z",
    ]);
    expect(chain.map((entry) => entry.manifest.count)).toEqual([3, 5, 7]);
    expect(chain[0]?.manifest.prev).toBeNull();
    expect(chain[1]?.manifest.prev).toBe(chain[0]?.hash);
    expect(chain[2]?.manifest.prev).toBe(chain[1]?.hash);
    expect(chain[2]?.manifest.root).toBe(await merkleRoot(ids, SHA256));
    expect(chain[2]?.manifest.hash).toBe(SHA256.name);
    expect(await readHead(storage, DEVICE)).toBe(chain[2]?.hash);
    expect(await listDevices(storage)).toEqual([DEVICE]);
  });

  it("writes nothing in a quiet hour", async () => {
    const { storage, ids, lastHead } = await writeHistory();
    const before = await Promise.all(
      (["manifests/", "ids/", "envelopes/", "heads/"] as const).map((p) => storage.list(p)),
    );
    const result = await writeSnapshot({
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS + 5 * HOUR_MS,
      eventIds: [...ids].reverse(),
      signer,
      hash: SHA256,
      lastHead,
    });
    expect(result.written).toBe(false);
    expect(result.latest?.manifest.at).toBe("2026-12-04T02:00:00Z");
    const after = await Promise.all(
      (["manifests/", "ids/", "envelopes/", "heads/"] as const).map((p) => storage.list(p)),
    );
    expect(after).toEqual(before);
  });

  it("stores each envelope once", async () => {
    const { storage, hours } = await writeHistory();
    const [first] = hours[0] ?? [];
    if (first === undefined) {
      throw new Error("no events");
    }
    expect(await storeEnvelope(storage, first.id, UTF8.encode("other bytes"))).toBe(false);
    expect(await storage.get(envelopeKey(first.id))).toEqual(fakeSeal(first.event));
  });

  it("refuses a second manifest for the same hour, or an earlier one", async () => {
    const { storage, ids, lastHead } = await writeHistory();
    for (const hour of [2, 1]) {
      await expect(
        writeSnapshot({
          storage,
          project: TEST_PROJECT,
          at: TEST_EPOCH_MS + hour * HOUR_MS,
          eventIds: [...ids, "f".repeat(64)],
          signer,
          hash: SHA256,
          lastHead,
        }),
      ).rejects.toThrow(SnapshotWriteError);
    }
  });

  it("refuses to drop an event of the previous manifest", async () => {
    const { storage, ids, lastHead } = await writeHistory();
    await expect(
      writeSnapshot({
        storage,
        project: TEST_PROJECT,
        at: TEST_EPOCH_MS + 3 * HOUR_MS,
        eventIds: [...ids.slice(1), "f".repeat(64)],
        signer,
        hash: SHA256,
        lastHead,
      }),
    ).rejects.toThrow(SnapshotWriteError);
  });

  it("refuses a bad project or device", async () => {
    for (const [project, device] of [
      ["../x", DEVICE],
      [TEST_PROJECT, "../x"],
      [TEST_PROJECT, ""],
    ] as const) {
      await expect(
        writeSnapshot({
          storage: memoryStorage(),
          project,
          at: TEST_EPOCH_MS,
          eventIds: [],
          signer: fakeSigner(device),
          hash: SHA256,
          lastHead: null,
        }),
      ).rejects.toThrow(SnapshotWriteError);
    }
  });

  it("keeps one chain per device in one storage", async () => {
    const { storage, ids } = await writeHistory();
    await writeSnapshot({
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS,
      eventIds: ids.slice(0, 2),
      signer: fakeSigner("phone"),
      hash: SHA256,
      lastHead: null,
    });
    expect(await listDevices(storage)).toEqual([DEVICE, "phone"]);
    expect(await verify(storage)).toHaveLength(3);
    const phone = await verifyChain({
      storage,
      project: TEST_PROJECT,
      device: "phone",
      hash: SHA256,
      verifier: fakeVerifier,
    });
    expect(phone.map((entry) => entry.manifest.count)).toEqual([2]);
  });

  it("gives an empty chain for a device with no head", async () => {
    expect(await verify(memoryStorage())).toEqual([]);
  });
});

describe("the chain check fails on any change", () => {
  it("fails when a manifest's bytes change", async () => {
    const { storage } = await writeHistory();
    const chain = await verify(storage);
    for (const { hash, manifest } of chain) {
      const copy = memoryStorage();
      for (const prefix of ["manifests/", "ids/", "heads/"] as const) {
        for (const key of await storage.list(prefix)) {
          await copy.put(key, (await storage.get(key)) as Uint8Array);
        }
      }
      await overwrite(copy, hash, { ...manifest, count: manifest.count + 1 });
      await expect(verify(copy)).rejects.toThrow(SnapshotIntegrityError);
    }
  });

  it("fails when a re-signed manifest by another device replaces one", async () => {
    const { storage } = await writeHistory();
    const [first, second, third] = await verify(storage);
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("short chain");
    }
    // An attacker rewrites the middle manifest, stores it under its new hash,
    // and points the newest one at it. They cannot sign as the device.
    const attacker = fakeSigner("attacker");
    const forgedMiddle = { ...second.manifest };
    forgedMiddle.sig = await attacker.sign(manifestSigningBytes(forgedMiddle));
    const forgedHex = toHex(await SHA256.digest(encodeManifest(forgedMiddle)));
    await storage.put(`manifests/${forgedHex}`, encodeManifest(forgedMiddle));
    const relinked = { ...third.manifest, prev: forgedHex };
    await storage.put("heads/laptop", UTF8.encode(forgedHex));
    await expect(verify(storage)).rejects.toThrow(/bad signature/);
    // Relinking the newest manifest instead breaks its own signature.
    const relinkedHex = toHex(await SHA256.digest(encodeManifest(relinked)));
    await storage.put(`manifests/${relinkedHex}`, encodeManifest(relinked));
    await storage.put("heads/laptop", UTF8.encode(relinkedHex));
    await expect(verify(storage)).rejects.toThrow(/bad signature/);
  });

  it("fails when an ID list changes", async () => {
    const { storage } = await writeHistory();
    const [first] = await verify(storage);
    const root = first?.manifest.root as string;
    const ids = JSON.parse(new TextDecoder().decode(await storage.get(`ids/${root}`)));
    await storage.put(`ids/${root}`, UTF8.encode(canonicalJson(ids.slice(1))));
    await expect(verify(storage)).rejects.toThrow(SnapshotIntegrityError);
    // Without the ID check, only the manifests are checked, and they are intact.
    expect(await verify(storage, { checkEventIds: false })).toHaveLength(3);
  });

  it("fails when a manifest is missing, or the head is not a hash", async () => {
    const { storage } = await writeHistory();
    const [first] = await verify(storage);
    await storage.delete(`manifests/${first?.hash}`);
    await expect(verify(storage)).rejects.toThrow(/missing/);
    await storage.put("heads/laptop", UTF8.encode("not a hash"));
    await expect(verify(storage)).rejects.toThrow(SnapshotIntegrityError);
  });

  it("fails for the wrong project, or a manifest made with another hash", async () => {
    const { storage } = await writeHistory();
    await expect(
      verifyChain({
        storage,
        project: "other",
        device: DEVICE,
        hash: SHA256,
        verifier: fakeVerifier,
      }),
    ).rejects.toThrow(/another project/);
    const relabeled: HashFunction = { name: "blake2b-256", digest: SHA256.digest };
    const head = (await readHead(storage, DEVICE)) as string;
    await expect(loadManifest(storage, head, relabeled)).rejects.toThrow(/uses sha-256/);
  });

  it("fails on manifests that are not valid", async () => {
    const storage = memoryStorage();
    for (const bytes of [UTF8.encode("{"), UTF8.encode('{"v":1}'), Uint8Array.of(0xff)]) {
      const key = toHex(await SHA256.digest(bytes));
      await storage.put(`manifests/${key}`, bytes);
      await expect(loadManifest(storage, key, SHA256)).rejects.toThrow(SnapshotIntegrityError);
    }
  });
});

describe("a head someone moved is caught", () => {
  it("refuses to write on a head moved back, deleted, or forged", async () => {
    const { storage, ids, lastHead } = await writeHistory();
    const [first] = await verify(storage);
    const next = {
      storage,
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS + 5 * HOUR_MS,
      eventIds: [...ids, "f".repeat(64)],
      signer,
      hash: SHA256,
      lastHead,
    };
    // Moved back to the first manifest.
    await storage.put(headKey(DEVICE), UTF8.encode(first?.hash as string));
    await expect(writeSnapshot(next)).rejects.toThrow(/not the last manifest it wrote/);
    // Deleted.
    await storage.delete(headKey(DEVICE));
    await expect(writeSnapshot(next)).rejects.toThrow(/not the last manifest it wrote/);
    // A device that has written nothing refuses a head it did not write.
    await storage.put(headKey(DEVICE), UTF8.encode(lastHead as string));
    await expect(writeSnapshot({ ...next, lastHead: null })).rejects.toThrow(
      /not the last manifest it wrote/,
    );
    // Put back, the write goes ahead and links to the real head.
    const result = await writeSnapshot(next);
    expect(result.latest?.manifest.prev).toBe(lastHead);
  });

  it("verifyChain fails when the chain no longer holds a known head", async () => {
    const { storage, lastHead } = await writeHistory();
    const [first] = await verify(storage);
    expect(await verify(storage, { knownHead: lastHead as string })).toHaveLength(3);
    expect(await verify(storage, { knownHead: first?.hash as string })).toHaveLength(3);
    await storage.put(headKey(DEVICE), UTF8.encode(first?.hash as string));
    // Without a known head, the shorter chain still verifies: the head is not signed.
    expect(await verify(storage)).toHaveLength(1);
    await expect(verify(storage, { knownHead: lastHead as string })).rejects.toThrow(
      /no longer holds/,
    );
    await storage.delete(headKey(DEVICE));
    await expect(verify(storage, { knownHead: lastHead as string })).rejects.toThrow(
      /no longer holds/,
    );
  });
});

describe("retraction", () => {
  it("keeps the envelope, removes the key record, and the chain still verifies", async () => {
    const { storage, hours } = await writeHistory();
    const fact = hours[0]?.[1];
    if (fact === undefined) {
      throw new Error("no fact");
    }
    const before = await verify(storage);
    await retractKeyRecord(storage, fact.id);
    expect(await storage.get(keyRecordKey(fact.id))).toBeUndefined();
    expect(await storage.get(envelopeKey(fact.id))).toEqual(fakeSeal(fact.event));
    expect(await verify(storage)).toEqual(before);
  });
});
