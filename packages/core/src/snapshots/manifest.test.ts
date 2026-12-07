import { describe, expect, it } from "vitest";
import { canonicalJson } from "../canonical.js";
import {
  CryptoFormatError,
  CryptoVerifyError,
  cryptoPrimitives,
  type ProjectSubkey,
  projectSubkey,
} from "../crypto/index.js";
import { memoryStorage } from "../storage/memory.js";
import { headKey, idsKey, manifestKey } from "../storage/storage.js";
import { TEST_EPOCH_MS, TEST_PROJECT } from "../test-support.js";
import {
  SnapshotIntegrityError,
  SnapshotKeyError,
  SnapshotVersionError,
  SnapshotWriteError,
} from "./errors.js";
import { snapshotHash, toHex } from "./hash.js";
import {
  buildManifest,
  encodeManifest,
  HOUR_MS,
  hourOf,
  ID_LIST_SEALING_TAG,
  ID_LIST_VERSION,
  listDevices,
  loadEventIds,
  loadManifest,
  MANIFEST_SEALING_TAG,
  MANIFEST_VERSION,
  type Manifest,
  manifestHash,
  manifestSigningBytes,
  openSealedFields,
  readHead,
  sealIdList,
  type VerifyChainOptions,
  verifyChain,
  writeSnapshot,
} from "./manifest.js";
import { merkleRoot } from "./merkle.js";
import { retractKeyRecord } from "./records.js";
import { newDevice, projectKeys, type WrittenHistory, writeHistory } from "./test-support.js";

const UTF8 = new TextEncoder();
const NEW_EVENT = "f".repeat(64);

const verify = (history: WrittenHistory, options: Partial<VerifyChainOptions> = {}) =>
  verifyChain({
    storage: history.storage,
    project: TEST_PROJECT,
    device: history.device.device,
    verifier: history.verifier,
    projectKeyFor: history.keys.projectKeyFor,
    ...options,
  });

// The next write for a history: hour 5, with one new event.
const nextWrite = (history: WrittenHistory) => ({
  storage: history.storage,
  project: TEST_PROJECT,
  at: TEST_EPOCH_MS + 5 * HOUR_MS,
  eventIds: [...history.ids, NEW_EVENT],
  signer: history.device.signer,
  projectKey: history.keys.current,
  projectKeyFor: history.keys.projectKeyFor,
  lastHead: history.lastHead,
});

// Stores a manifest the device signed, with chosen fields, and points the
// head at it. Returns its hash.
async function plant(
  history: WrittenHistory,
  fields: { at: string; count: number },
  options: { root?: string; prev?: string | null; device?: string; ids?: string[] } = {},
): Promise<string> {
  const hash = await snapshotHash();
  const ids = options.ids;
  const root =
    options.root ?? (ids === undefined ? history.chain[2]?.manifest.root : merkleRoot(ids, hash));
  if (ids !== undefined) {
    await history.storage.put(
      idsKey(root as string),
      await sealIdList([...ids].sort(), {
        project: TEST_PROJECT,
        root: root as string,
        epoch: 0,
        keyId: history.chain[0]?.manifest.keyId as string,
        key: history.keys.current.key,
      }),
    );
  }
  const manifest = await buildManifest({
    project: TEST_PROJECT,
    root: root as string,
    prev: options.prev === undefined ? (history.chain[2]?.hash ?? null) : options.prev,
    device: options.device ?? history.device.device,
    epoch: 0,
    keyId: history.chain[0]?.manifest.keyId as string,
    fields,
    key: history.keys.current.key,
    signer: history.device.signer,
  });
  const stored = await manifestHash(manifest);
  await history.storage.put(manifestKey(stored), encodeManifest(manifest));
  await history.storage.put(headKey(history.device.device), UTF8.encode(stored));
  return stored;
}

describe("hourOf", () => {
  it("floors to the UTC hour, and refuses times outside years 0 to 9999", () => {
    expect(hourOf(Date.UTC(2026, 11, 4, 13, 59, 59, 999))).toBe("2026-12-04T13:00:00Z");
    expect(hourOf(Date.UTC(2026, 11, 4, 14))).toBe("2026-12-04T14:00:00Z");
    expect(() => hourOf(Number.NaN)).toThrow(RangeError);
    expect(() => hourOf(Date.UTC(10_000, 0, 1))).toThrow(RangeError);
  });
});

describe("writeSnapshot and verifyChain", () => {
  it("writes a linked, signed manifest per hour that verifies", async () => {
    const history = await writeHistory();
    const { chain } = history;
    expect(chain.map((s) => s.at)).toEqual([
      "2026-12-04T00:00:00Z",
      "2026-12-04T01:00:00Z",
      "2026-12-04T02:00:00Z",
    ]);
    expect(chain.map((s) => s.count)).toEqual([3, 5, 7]);
    expect(chain[0]?.manifest.prev).toBeNull();
    expect(chain[1]?.manifest.prev).toBe(chain[0]?.hash);
    expect(chain[2]?.manifest.prev).toBe(chain[1]?.hash);
    expect(chain[2]?.manifest.hash).toBe("blake2b-256");
    expect(await readHead(history.storage, history.device.device)).toBe(history.lastHead);
    expect(await listDevices(history.storage)).toEqual([history.device.device]);
  });

  it("keeps the hour and the count out of what storage sees", async () => {
    const history = await writeHistory();
    for (const snapshot of history.chain) {
      const stored = new TextDecoder().decode(
        await history.storage.get(manifestKey(snapshot.hash)),
      );
      expect(stored).not.toContain("2026");
      expect(stored).not.toMatch(/"at"|"count"/);
      expect(Object.keys(JSON.parse(stored)).sort()).toEqual(
        [
          "device",
          "epoch",
          "hash",
          "keyId",
          "prev",
          "project",
          "root",
          "sealed",
          "sig",
          "v",
        ].sort(),
      );
    }
  });

  it("opens the sealed fields only with the project key of their epoch", async () => {
    const history = await writeHistory();
    const manifest = history.chain[0]?.manifest as Manifest;
    expect(await openSealedFields(manifest, history.keys.projectKeyFor)).toEqual({
      at: "2026-12-04T00:00:00Z",
      count: 3,
    });
    const other = await projectKeys();
    await expect(openSealedFields(manifest, () => other.current.key)).rejects.toThrow(
      SnapshotIntegrityError,
    );
    await expect(openSealedFields(manifest, () => undefined)).rejects.toThrow(SnapshotKeyError);
    await expect(verify(history, { projectKeyFor: () => undefined })).rejects.toThrow(
      SnapshotKeyError,
    );
    // A sealed field moved to another manifest does not open there.
    const moved = { ...(history.chain[1]?.manifest as Manifest), sealed: manifest.sealed };
    await expect(openSealedFields(moved, history.keys.projectKeyFor)).rejects.toThrow(
      SnapshotIntegrityError,
    );
  });

  it("writes nothing in a quiet hour", async () => {
    const history = await writeHistory();
    const prefixes = ["manifests/", "ids/", "envelopes/", "heads/"] as const;
    const before = await Promise.all(prefixes.map((p) => history.storage.list(p)));
    const result = await writeSnapshot({
      ...nextWrite(history),
      eventIds: [...history.ids].reverse(),
    });
    expect(result.written).toBe(false);
    expect(result.latest?.at).toBe("2026-12-04T02:00:00Z");
    expect(await Promise.all(prefixes.map((p) => history.storage.list(p)))).toEqual(before);
  });

  it("refuses a second manifest for the same hour, or an earlier one", async () => {
    const history = await writeHistory();
    for (const hour of [2, 1]) {
      await expect(
        writeSnapshot({ ...nextWrite(history), at: TEST_EPOCH_MS + hour * HOUR_MS }),
      ).rejects.toThrow(SnapshotWriteError);
    }
  });

  it("refuses to drop an event of the previous manifest", async () => {
    const history = await writeHistory();
    await expect(
      writeSnapshot({ ...nextWrite(history), eventIds: [...history.ids.slice(1), NEW_EVENT] }),
    ).rejects.toThrow(SnapshotWriteError);
  });

  it("writes nothing when a check fails", async () => {
    const history = await writeHistory();
    const before = await history.storage.list("ids/");
    const badSigner = { device: history.device.device, sign: async () => "x".repeat(2_000) };
    await expect(writeSnapshot({ ...nextWrite(history), signer: badSigner })).rejects.toThrow(
      /signature a manifest cannot hold/,
    );
    await expect(
      writeSnapshot({ ...nextWrite(history), projectKeyFor: () => undefined }),
    ).rejects.toThrow(SnapshotKeyError);
    expect(await history.storage.list("ids/")).toEqual(before);
    expect(await readHead(history.storage, history.device.device)).toBe(history.lastHead);
  });

  it("refuses a bad project, device, or epoch", async () => {
    const device = await newDevice();
    const keys = await projectKeys();
    const base = {
      storage: memoryStorage(),
      project: TEST_PROJECT,
      at: TEST_EPOCH_MS,
      eventIds: [],
      signer: device.signer,
      projectKey: keys.current,
      projectKeyFor: keys.projectKeyFor,
      lastHead: null,
    };
    for (const bad of [
      { project: "../x" },
      { signer: { ...device.signer, device: "../x" } },
      { signer: { ...device.signer, device: "" } },
      { projectKey: { epoch: -1, key: keys.current.key } },
      { projectKey: { epoch: 0, key: new Uint8Array(5) } },
    ]) {
      await expect(writeSnapshot({ ...base, ...bad })).rejects.toThrow(SnapshotWriteError);
    }
  });

  it("keeps one chain per device in one storage", async () => {
    const history = await writeHistory();
    const phone = await newDevice();
    await writeSnapshot({
      ...nextWrite(history),
      at: TEST_EPOCH_MS,
      eventIds: history.ids.slice(0, 2),
      signer: phone.signer,
      lastHead: null,
    });
    expect((await listDevices(history.storage)).sort()).toEqual(
      [history.device.device, phone.device].sort(),
    );
    expect(await verify(history)).toHaveLength(3);
    // The phone's manifests do not verify against the laptop's key.
    await expect(verify(history, { device: phone.device })).rejects.toThrow(/bad signature/);
  });

  it("gives an empty chain for a device with no head", async () => {
    const history = await writeHistory();
    const other = await newDevice();
    expect(await verify(history, { device: other.device })).toEqual([]);
  });
});

describe("the chain check fails on any change", () => {
  it("fails when a manifest's bytes change", async () => {
    const history = await writeHistory();
    for (const { hash, manifest } of history.chain) {
      const copy = memoryStorage();
      for (const prefix of ["manifests/", "ids/", "heads/"] as const) {
        for (const key of await history.storage.list(prefix)) {
          await copy.put(key, (await history.storage.get(key)) as Uint8Array);
        }
      }
      await copy.put(manifestKey(hash), encodeManifest({ ...manifest, epoch: manifest.epoch + 1 }));
      await expect(verify({ ...history, storage: copy })).rejects.toThrow(SnapshotIntegrityError);
    }
  });

  it("refuses each manifest and ID list version it does not read with a version error", async () => {
    const history = await writeHistory();
    const manifest = history.chain[0]?.manifest as Manifest;
    const hash = await snapshotHash();
    for (const v of [1, 2, MANIFEST_VERSION + 1]) {
      const bytes = UTF8.encode(canonicalJson({ ...manifest, v }));
      const stored = toHex(hash.digest(bytes));
      await history.storage.put(manifestKey(stored), bytes);
      const error = await loadManifest(history.storage, stored).catch((caught: unknown) => caught);
      expect(error, `manifest v${v}`).toBeInstanceOf(SnapshotVersionError);
      expect(error).toBeInstanceOf(SnapshotIntegrityError);
      expect((error as SnapshotVersionError).found).toBe(v);
      expect((error as Error).message).toMatch(
        v < MANIFEST_VERSION ? /older format/ : /newer format/,
      );
    }
    const root = manifest.root;
    const list = JSON.parse(
      new TextDecoder().decode((await history.storage.get(idsKey(root))) as Uint8Array),
    ) as Record<string, unknown>;
    const source = (storage: ReturnType<typeof memoryStorage>) => ({
      storage,
      project: TEST_PROJECT,
      projectKeyFor: history.keys.projectKeyFor,
    });
    const count = history.chain[0]?.count as number;
    for (const v of [1, ID_LIST_VERSION + 1]) {
      // A list of another format: it does not open as this version.
      const other = memoryStorage();
      const sealedText = String(list.sealed);
      const garbled = `${sealedText.startsWith("A") ? "B" : "A"}${sealedText.slice(1)}`;
      await other.put(
        idsKey(root),
        UTF8.encode(canonicalJson({ ...list, v, sealed: garbled } as never)),
      );
      await expect(loadEventIds(source(other), root, count), `ID list v${v}`).rejects.toThrow(
        SnapshotVersionError,
      );
      // This version's list with only its `v` changed opens, so it is tampering.
      const edited = memoryStorage();
      await edited.put(idsKey(root), UTF8.encode(canonicalJson({ ...list, v } as never)));
      const error = await loadEventIds(source(edited), root, count).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(SnapshotIntegrityError);
      expect(error).not.toBeInstanceOf(SnapshotVersionError);
      expect((error as Error).message).toMatch(/stored version was changed/);
    }
  });

  it("fails on a manifest that is not in canonical form", async () => {
    const history = await writeHistory();
    const manifest = history.chain[2]?.manifest as Manifest;
    const spaced = UTF8.encode(JSON.stringify(manifest, null, 1));
    const hash = await snapshotHash();
    const stored = toHex(hash.digest(spaced));
    await history.storage.put(manifestKey(stored), spaced);
    await expect(loadManifest(history.storage, stored)).rejects.toThrow(/canonical form/);
  });

  it("fails when a manifest is signed by another device's key", async () => {
    const history = await writeHistory();
    const attacker = await newDevice();
    const manifest = history.chain[2]?.manifest as Manifest;
    const forged = { ...manifest, sig: await attacker.signer.sign(manifestSigningBytes(manifest)) };
    const hash = await manifestHash(forged);
    await history.storage.put(manifestKey(hash), encodeManifest(forged));
    await history.storage.put(headKey(history.device.device), UTF8.encode(hash));
    await expect(verify(history)).rejects.toThrow(/bad signature/);
  });

  it("fails when a newer manifest is not in a later hour", async () => {
    const history = await writeHistory();
    await plant(history, { at: "2026-12-04T02:00:00Z", count: 7 });
    await expect(verify(history)).rejects.toThrow(/out of order/);
  });

  it("fails when a newer manifest has fewer events", async () => {
    const history = await writeHistory();
    await plant(history, { at: "2026-12-04T03:00:00Z", count: 6 });
    await expect(verify(history)).rejects.toThrow(/out of order/);
  });

  it("fails when the count does not match the ID list", async () => {
    const history = await writeHistory();
    await plant(history, { at: "2026-12-04T03:00:00Z", count: 8 });
    await expect(verify(history)).rejects.toThrow(/wrong count/);
  });

  it("fails when an ID list with a correct root drops an earlier event", async () => {
    const history = await writeHistory();
    const ids = [...history.ids.slice(1), NEW_EVENT];
    await plant(history, { at: "2026-12-04T03:00:00Z", count: ids.length }, { ids });
    await expect(verify(history)).rejects.toThrow(/drops event/);
  });

  it("fails when a manifest names another device", async () => {
    const history = await writeHistory();
    const other = await newDevice();
    await plant(history, { at: "2026-12-04T03:00:00Z", count: 7 }, { device: other.device });
    await expect(verify(history)).rejects.toThrow(/another device/);
  });

  it("fails when an ID list changes", async () => {
    const history = await writeHistory();
    const fresh = memoryStorage();
    for (const prefix of ["manifests/", "ids/", "heads/"] as const) {
      for (const key of await history.storage.list(prefix)) {
        await fresh.put(key, (await history.storage.get(key)) as Uint8Array);
      }
    }
    const root = history.chain[0]?.manifest.root as string;
    const swapped = [...history.ids.slice(0, 2), NEW_EVENT].sort();
    const keyId = history.chain[0]?.manifest.keyId as string;
    await fresh.put(
      idsKey(root),
      await sealIdList(swapped, {
        project: TEST_PROJECT,
        root,
        epoch: 0,
        keyId,
        key: history.keys.current.key,
      }),
    );
    await expect(verify({ ...history, storage: fresh })).rejects.toThrow(/does not match the root/);
    expect(await verify({ ...history, storage: fresh }, { checkEventIds: false })).toHaveLength(3);
  });

  it("fails when a manifest is missing, or the head is not a hash", async () => {
    const history = await writeHistory();
    await history.storage.put(headKey(history.device.device), UTF8.encode("0".repeat(64)));
    await expect(verify(history)).rejects.toThrow(/missing/);
    await history.storage.put(headKey(history.device.device), UTF8.encode("not a hash"));
    await expect(verify(history)).rejects.toThrow(SnapshotIntegrityError);
  });

  it("fails for the wrong project", async () => {
    const history = await writeHistory();
    await expect(verify(history, { project: "other" })).rejects.toThrow(/another project/);
  });

  it("fails on manifests that are not valid, including a hour that does not exist", async () => {
    const history = await writeHistory();
    const hash = await snapshotHash();
    for (const bytes of [UTF8.encode("{"), UTF8.encode('{"v":2}'), Uint8Array.of(0xff)]) {
      const key = toHex(hash.digest(bytes));
      await history.storage.put(manifestKey(key), bytes);
      await expect(loadManifest(history.storage, key)).rejects.toThrow(SnapshotIntegrityError);
    }
    for (const at of ["2026-02-30T00:00:00Z", "2026-12-04T25:00:00Z"]) {
      await plant(history, { at, count: 7 });
      await expect(verify(history)).rejects.toThrow(/sealed hour and count are not valid/);
    }
  });
});

describe("per-purpose subkeys", () => {
  // Each sealed part opens only with its own subkey of the project key: not
  // with the project key itself, and not with another purpose's subkey.
  it("seal a manifest's hour and count with the snapshotFields subkey", async () => {
    const history = await writeHistory();
    const crypto = await cryptoPrimitives();
    const projectKey = history.keys.current.key;
    const manifest = history.chain[0]?.manifest as Manifest;
    const { v, project, hash, root, prev, device, epoch, keyId } = manifest;
    const context = {
      tag: MANIFEST_SEALING_TAG,
      fields: [UTF8.encode(canonicalJson({ v, project, hash, root, prev, device, epoch, keyId }))],
    };
    const sealed = crypto.fromBase64Url(manifest.sealed);
    const opened = crypto.open(
      sealed,
      context,
      await projectSubkey(projectKey, "snapshotFields"),
      "snapshotFields",
    );
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual({
      at: history.chain[0]?.at,
      count: history.chain[0]?.count,
    });
    // The raw project key is refused before anything opens.
    expect(() =>
      crypto.open(sealed, context, projectKey as ProjectSubkey<"snapshotFields">, "snapshotFields"),
    ).toThrow(CryptoFormatError);
    // Another purpose's subkey is refused too, and does not open under its own purpose.
    const other = await projectSubkey(projectKey, "snapshotIdList");
    expect(() => crypto.open(sealed, context, other as never, "snapshotFields")).toThrow(
      CryptoFormatError,
    );
    expect(() => crypto.open(sealed, context, other, "snapshotIdList")).toThrow(CryptoVerifyError);
  });

  it("seal an ID list with the snapshotIdList subkey", async () => {
    const history = await writeHistory();
    const crypto = await cryptoPrimitives();
    const projectKey = history.keys.current.key;
    const manifest = history.chain[0]?.manifest as Manifest;
    const stored = (await history.storage.get(idsKey(manifest.root))) as Uint8Array;
    const wrapper = JSON.parse(new TextDecoder().decode(stored)) as {
      v: number;
      epoch: number;
      keyId: string;
      sealed: string;
    };
    expect(wrapper.v).toBe(ID_LIST_VERSION);
    const context = {
      tag: ID_LIST_SEALING_TAG,
      fields: [
        UTF8.encode(
          canonicalJson({
            v: ID_LIST_VERSION,
            project: TEST_PROJECT,
            root: manifest.root,
            epoch: wrapper.epoch,
            keyId: wrapper.keyId,
          }),
        ),
      ],
    };
    const sealed = crypto.fromBase64Url(wrapper.sealed);
    const ids = JSON.parse(
      new TextDecoder().decode(
        crypto.open(
          sealed,
          context,
          await projectSubkey(projectKey, "snapshotIdList"),
          "snapshotIdList",
        ),
      ),
    );
    expect(ids).toHaveLength(history.chain[0]?.count as number);
    // The raw project key is refused before anything opens.
    expect(() =>
      crypto.open(sealed, context, projectKey as ProjectSubkey<"snapshotIdList">, "snapshotIdList"),
    ).toThrow(CryptoFormatError);
    const other = await projectSubkey(projectKey, "snapshotFields");
    expect(() => crypto.open(sealed, context, other as never, "snapshotIdList")).toThrow(
      CryptoFormatError,
    );
    expect(() => crypto.open(sealed, context, other, "snapshotFields")).toThrow(CryptoVerifyError);
  });
});

describe("ID lists", () => {
  it("are sealed and padded, so storage sees neither the IDs nor the exact count", async () => {
    const history = await writeHistory();
    const sizes = [];
    for (const snapshot of history.chain) {
      const stored = (await history.storage.get(idsKey(snapshot.manifest.root))) as Uint8Array;
      const text = new TextDecoder().decode(stored);
      for (const id of history.ids) {
        expect(text).not.toContain(id);
      }
      sizes.push(stored.length);
    }
    // Lists of 3, 5, and 7 IDs fall in one bucket, so they store the same size.
    expect(new Set(sizes).size).toBe(1);
  });

  it("are capped in size before they are read, and kept in memory once checked", async () => {
    const history = await writeHistory();
    const fresh = memoryStorage();
    const root = history.chain[0]?.manifest.root as string;
    const source = {
      storage: fresh,
      project: TEST_PROJECT,
      projectKeyFor: history.keys.projectKeyFor,
    };
    const list = (await history.storage.get(idsKey(root))) as Uint8Array;
    await fresh.put(idsKey(root), new Uint8Array(10_000_000));
    await expect(loadEventIds(source, root, 3)).rejects.toThrow(/limit/);
    await fresh.put(idsKey(root), list);
    // Another project's source does not open it: the project is bound in.
    await expect(loadEventIds({ ...source, project: "other" }, root, 3)).rejects.toThrow(
      /does not open/,
    );
    expect(await loadEventIds(source, root, 3)).toHaveLength(3);
    await fresh.put(idsKey(root), UTF8.encode("[]"));
    expect(await loadEventIds(source, root, 3)).toHaveLength(3);
    await expect(loadEventIds(source, root, 4)).rejects.toThrow(/wrong count/);
  });
});

describe("a head someone moved is caught", () => {
  it("refuses to write on a head moved back, deleted, or forged", async () => {
    const history = await writeHistory();
    const first = history.chain[0]?.hash as string;
    const head = headKey(history.device.device);
    await history.storage.put(head, UTF8.encode(first));
    await expect(writeSnapshot(nextWrite(history))).rejects.toThrow(/not the last manifest/);
    await history.storage.put(head, UTF8.encode(history.lastHead));
    await expect(writeSnapshot({ ...nextWrite(history), lastHead: null })).rejects.toThrow(
      /not the last manifest/,
    );
    const result = await writeSnapshot(nextWrite(history));
    expect(result.latest?.manifest.prev).toBe(history.lastHead);
  });

  it("verifyChain fails when the chain no longer holds a known head", async () => {
    const history = await writeHistory();
    const first = history.chain[0]?.hash as string;
    expect(await verify(history, { knownHead: history.lastHead })).toHaveLength(3);
    expect(await verify(history, { knownHead: first })).toHaveLength(3);
    await history.storage.put(headKey(history.device.device), UTF8.encode(first));
    // Without a known head, the shorter chain still verifies: the head is not signed.
    expect(await verify(history)).toHaveLength(1);
    await expect(verify(history, { knownHead: history.lastHead })).rejects.toThrow(
      /no longer holds/,
    );
  });
});

describe("retraction", () => {
  it("keeps the envelope, removes the key record, and the chain still verifies", async () => {
    const history = await writeHistory();
    const fact = history.hours[0]?.[1];
    if (fact === undefined) {
      throw new Error("no fact");
    }
    const envelope = await history.storage.get(`envelopes/${fact.id}`);
    await retractKeyRecord(history.storage, fact.id);
    expect(await history.storage.get(`keys/${fact.id}`)).toBeUndefined();
    expect(await history.storage.get(`envelopes/${fact.id}`)).toEqual(envelope);
    expect((await verify(history)).map((s) => s.hash)).toEqual(history.chain.map((s) => s.hash));
  });
});
