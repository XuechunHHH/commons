import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { CryptoFormatError, CryptoVerifyError, utf8 } from "./bytes.js";
import { newMember, newProject, openTestEvent, sealTestEvent } from "./crypto.test-support.js";
import {
  checkSigningKeyPair,
  exportDeviceKeys,
  generateDeviceKeys,
  importDeviceKeys,
  projectKeyId,
} from "./keys.js";
import {
  DEVICE_KEYS_SECRET,
  InMemorySecretStore,
  loadDeviceKeys,
  loadProjectKey,
  saveDeviceKeys,
  saveProjectKey,
} from "./keystore.js";
import { IndexedDbSecretStore, SECRET_DB_NAME } from "./keystore-indexeddb.js";
import {
  createRecoveryCode,
  defaultRecoveryLimits,
  deriveRecoveryKey,
  openRecoveryKit,
  parseRecoveryCode,
  sealRecoveryKit,
} from "./recovery.js";

function openDb(indexedDB: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

function read<T>(db: IDBDatabase, storeName: string, key: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = db.transaction(storeName, "readonly").objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

function write(db: IDBDatabase, storeName: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

describe("device keys", () => {
  it("export and import round trip", async () => {
    const keys = await generateDeviceKeys();
    expect(await importDeviceKeys(await exportDeviceKeys(keys))).toEqual(keys);
  });

  it("refuses keys whose public half does not match the secret half", async () => {
    const a = await exportDeviceKeys(await generateDeviceKeys());
    const b = await exportDeviceKeys(await generateDeviceKeys());
    for (const mixed of [
      { ...a, signPublicKey: b.signPublicKey },
      { ...a, boxPublicKey: b.boxPublicKey },
      // The secret key embeds a copy of the public key; swapping it is caught too.
      { ...a, signSecretKey: b.signSecretKey },
    ]) {
      await expect(importDeviceKeys(mixed)).rejects.toBeInstanceOf(CryptoFormatError);
    }
  });

  it("refuses a secret key whose seed matches but whose embedded public key does not", async () => {
    const a = await generateDeviceKeys();
    const b = await generateDeviceKeys();
    // seed of A || public key of B, presented with A's public key: the seed
    // check alone passes, only the comparison of both halves catches it.
    const spliced = new Uint8Array(64);
    spliced.set(a.sign.secretKey.subarray(0, 32), 0);
    spliced.set(b.sign.publicKey, 32);
    await expect(checkSigningKeyPair(a.sign.publicKey, spliced)).rejects.toThrow(
      "signing public key does not match its secret key",
    );
    await expect(checkSigningKeyPair(a.sign.publicKey, a.sign.secretKey)).resolves.toBeUndefined();
  });
});

describe("in-memory secret store", () => {
  it("saves and loads device and project keys by key ID", async () => {
    const store = new InMemorySecretStore();
    const keys = await generateDeviceKeys();
    const p = await newProject();
    const key = p.keys.get(0) as Uint8Array;
    const keyId = await projectKeyId(p.project, 0, key);
    expect(await loadDeviceKeys(store)).toBeUndefined();
    await saveDeviceKeys(store, keys);
    await saveProjectKey(store, p.project, 0, keyId, key);
    expect(await loadDeviceKeys(store)).toEqual(keys);
    expect(await loadProjectKey(store, p.project, 0, keyId)).toEqual(key);
    expect(await loadProjectKey(store, p.project, 1, keyId)).toBeUndefined();
  });

  it("turns garbage stored device keys into a verify error", async () => {
    const store = new InMemorySecretStore();
    await store.put(DEVICE_KEYS_SECRET, utf8("not json"));
    await expect(loadDeviceKeys(store)).rejects.toBeInstanceOf(CryptoVerifyError);
  });
});

describe("IndexedDB secret store", () => {
  it("survives a restart: a new store on the same database loads the same keys", async () => {
    const indexedDB = new IDBFactory();
    const keys = await generateDeviceKeys();
    const first = new IndexedDbSecretStore({ indexedDB });
    await saveDeviceKeys(first, keys);
    await first.close();

    const second = new IndexedDbSecretStore({ indexedDB });
    expect(await loadDeviceKeys(second)).toEqual(keys);
    await second.delete(DEVICE_KEYS_SECRET);
    expect(await loadDeviceKeys(second)).toBeUndefined();
    await second.close();
  });

  it("stores only ciphertext, under a wrapping key that cannot be exported", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbSecretStore({ indexedDB });
    const secret = new Uint8Array(32).fill(7);
    await store.put("probe", secret);
    await store.close();

    const db = await openDb(indexedDB, SECRET_DB_NAME);
    const wrappingKey = await read<CryptoKey>(db, "wrapping-key", "aes-gcm");
    expect(wrappingKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", wrappingKey)).rejects.toThrow(
      /not extractable|extractable/i,
    );
    const stored = await read<{ ciphertext: ArrayBuffer }>(db, "secrets", "probe");
    expect(new Uint8Array(stored.ciphertext)).not.toEqual(secret);
    expect(stored.ciphertext.byteLength).toBe(32 + 16);
    db.close();
  });

  it("refuses a record moved to another name", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbSecretStore({ indexedDB, dbName: "swap" });
    await store.put("a", new Uint8Array([1, 2, 3]));
    await store.close();
    const db = await openDb(indexedDB, "swap");
    await write(db, "secrets", "b", await read(db, "secrets", "a"));
    db.close();
    const reopened = new IndexedDbSecretStore({ indexedDB, dbName: "swap" });
    await expect(reopened.get("b")).rejects.toThrow("stored secret does not decrypt");
    expect(await reopened.get("a")).toEqual(new Uint8Array([1, 2, 3]));
    await reopened.close();
  });

  it("does not cache a failed open, so the next call tries again", async () => {
    const real = new IDBFactory();
    let failures = 1;
    // An IDBFactory whose first open fails, as a browser does when storage is unavailable.
    const flaky = {
      open: (name: string, version?: number) => {
        if (failures > 0) {
          failures -= 1;
          const request = real.open(`${name}-unreachable`, version);
          queueMicrotask(() => {
            Object.defineProperty(request, "error", { value: new Error("storage unavailable") });
            request.onerror?.(new Event("error"));
          });
          request.onsuccess = null;
          return Object.assign(request, { onsuccess: null });
        }
        return real.open(name, version);
      },
    } as unknown as IDBFactory;
    const store = new IndexedDbSecretStore({ indexedDB: flaky, dbName: "flaky" });
    await expect(store.put("a", new Uint8Array([1]))).rejects.toThrow("storage unavailable");
    await store.put("a", new Uint8Array([1]));
    expect(await store.get("a")).toEqual(new Uint8Array([1]));
    await store.close();
  });

  it("refuses a stored wrapping key with other settings, such as an extractable one", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbSecretStore({ indexedDB, dbName: "planted" });
    await store.put("a", new Uint8Array([1]));
    await store.close();
    const db = await openDb(indexedDB, "planted");
    const planted = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
      "encrypt",
      "decrypt",
    ]);
    await write(db, "wrapping-key", "aes-gcm", planted);
    db.close();
    const reopened = new IndexedDbSecretStore({ indexedDB, dbName: "planted" });
    await expect(reopened.get("a")).rejects.toThrow("unexpected settings");
    await reopened.close();
  });
});

describe("recovery code", () => {
  it("restores keys that decrypt the project", async () => {
    const ana = await newMember();
    const p = await newProject(ana);
    const sealed = await sealTestEvent(p, 0, ana.memberId, ana.keys.sign, { n: "solo" });
    const code = await createRecoveryCode();
    expect(code).toMatch(/^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
    const kit = await sealRecoveryKit({
      code,
      device: ana.keys,
      projectKeys: [{ project: p.project, epoch: 0, key: p.keys.get(0) as Uint8Array }],
    });

    // A new device, with nothing but the code (typed loosely) and the kit.
    const typed = code.toLowerCase().replaceAll("-", " ");
    const recovered = await openRecoveryKit({ code: typed, kit: JSON.parse(JSON.stringify(kit)) });
    expect(recovered.device).toEqual(ana.keys);
    const keys = new Map(recovered.projectKeys.map((entry) => [entry.epoch, entry.key]));
    const opened = await openTestEvent({ ...p, keys }, sealed.envelope, sealed.keyRecord);
    expect(opened.eventBytes).toEqual(sealed.eventBytes);
  }, 30_000);

  it("refuses a wrong code, a changed kit, and an out-of-range cost", async () => {
    const ana = await newMember();
    const code = await createRecoveryCode();
    const kit = await sealRecoveryKit({ code, device: ana.keys, projectKeys: [] });
    await expect(openRecoveryKit({ code: await createRecoveryCode(), kit })).rejects.toThrow(
      "wrong recovery code",
    );
    await expect(
      openRecoveryKit({ code, kit: { ...kit, opslimit: kit.opslimit + 1 } }),
    ).rejects.toThrow("wrong recovery code");
    await expect(openRecoveryKit({ code, kit: { ...kit, memlimit: 2 ** 40 } })).rejects.toThrow(
      "memlimit is out of range",
    );
    await expect(openRecoveryKit({ code, kit: { ...kit, opslimit: 1000 } })).rejects.toThrow(
      "opslimit is out of range",
    );
  }, 30_000);

  it("rejects codes with the wrong length or characters", () => {
    expect(() => parseRecoveryCode("ABCD")).toThrow(CryptoFormatError);
    expect(() => parseRecoveryCode(`${"A".repeat(31)}1`)).toThrow(CryptoFormatError);
    expect(() => parseRecoveryCode("A".repeat(33))).toThrow(CryptoFormatError);
    expect(parseRecoveryCode("A".repeat(32))).toEqual(new Uint8Array(20));
  });

  it("leaves the caller's code bytes as they are", async () => {
    const codeBytes = parseRecoveryCode(await createRecoveryCode());
    const copy = codeBytes.slice();
    await deriveRecoveryKey(codeBytes, new Uint8Array(16), await defaultRecoveryLimits());
    expect(codeBytes).toEqual(copy);
  }, 30_000);
});
