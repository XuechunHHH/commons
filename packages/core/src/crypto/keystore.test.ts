import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { CryptoFormatError, CryptoVerifyError } from "./bytes.js";
import { newMember, newProject, openTestEvent, sealTestEvent } from "./crypto.test-support.js";
import { exportDeviceKeys, generateDeviceKeys, importDeviceKeys } from "./keys.js";
import {
  InMemorySecretStore,
  loadDeviceKeys,
  loadProjectKey,
  saveDeviceKeys,
  saveProjectKey,
} from "./keystore.js";
import { IndexedDbSecretStore, SECRET_DB_NAME } from "./keystore-indexeddb.js";
import {
  createRecoveryCode,
  openRecoveryKit,
  parseRecoveryCode,
  sealRecoveryKit,
} from "./recovery.js";

describe("device keys", () => {
  it("export and import round trip", async () => {
    const keys = await generateDeviceKeys();
    const imported = await importDeviceKeys(await exportDeviceKeys(keys));
    expect(imported).toEqual(keys);
  });

  it("refuses keys whose public half does not match the secret half", async () => {
    const a = await exportDeviceKeys(await generateDeviceKeys());
    const b = await exportDeviceKeys(await generateDeviceKeys());
    await expect(importDeviceKeys({ ...a, signPublicKey: b.signPublicKey })).rejects.toBeInstanceOf(
      CryptoFormatError,
    );
    await expect(importDeviceKeys({ ...a, boxPublicKey: b.boxPublicKey })).rejects.toBeInstanceOf(
      CryptoFormatError,
    );
    // The secret key embeds a copy of the public key; swapping both halves is caught too.
    await expect(importDeviceKeys({ ...a, signSecretKey: b.signSecretKey })).rejects.toBeInstanceOf(
      CryptoFormatError,
    );
  });
});

describe("in-memory secret store", () => {
  it("saves and loads device and project keys", async () => {
    const store = new InMemorySecretStore();
    const keys = await generateDeviceKeys();
    const { project, keys: projectKeys } = await newProject();
    expect(await loadDeviceKeys(store)).toBeUndefined();
    await saveDeviceKeys(store, keys);
    await saveProjectKey(store, project, 0, projectKeys.get(0) as Uint8Array);
    expect(await loadDeviceKeys(store)).toEqual(keys);
    expect(await loadProjectKey(store, project, 0)).toEqual(projectKeys.get(0));
    expect(await loadProjectKey(store, project, 1)).toBeUndefined();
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
    await second.delete("device-keys");
    expect(await loadDeviceKeys(second)).toBeUndefined();
    await second.close();
  });

  it("stores only ciphertext, under a wrapping key that cannot be exported", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbSecretStore({ indexedDB });
    const secret = new Uint8Array(32).fill(7);
    await store.put("probe", secret);
    await store.close();

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(SECRET_DB_NAME);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const read = <T>(storeName: string, key: string) =>
      new Promise<T>((resolve, reject) => {
        const req = db.transaction(storeName, "readonly").objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result as T);
        req.onerror = () => reject(req.error);
      });
    const wrappingKey = await read<CryptoKey>("wrapping-key", "aes-gcm");
    expect(wrappingKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", wrappingKey)).rejects.toThrow();
    const stored = await read<{ iv: Uint8Array; ciphertext: ArrayBuffer }>("secrets", "probe");
    expect(new Uint8Array(stored.ciphertext)).not.toEqual(secret);
    expect(stored.ciphertext.byteLength).toBe(32 + 16);
    db.close();
  });

  it("refuses a record moved to another name", async () => {
    const indexedDB = new IDBFactory();
    const store = new IndexedDbSecretStore({ indexedDB, dbName: "swap" });
    await store.put("a", new Uint8Array([1, 2, 3]));
    await store.close();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("swap");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("secrets", "readwrite");
      const secrets = tx.objectStore("secrets");
      const req = secrets.get("a");
      req.onsuccess = () => secrets.put(req.result, "b");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    const reopened = new IndexedDbSecretStore({ indexedDB, dbName: "swap" });
    await expect(reopened.get("b")).rejects.toThrow();
    expect(await reopened.get("a")).toEqual(new Uint8Array([1, 2, 3]));
    await reopened.close();
  });
});

describe("recovery code", () => {
  it("restores keys that decrypt the project", async () => {
    const p = await newProject();
    const ana = await newMember();
    const devices = new Map([[ana.memberId, [ana.deviceId]]]);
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
    const opened = await openTestEvent(p.project, keys, devices, sealed.envelope, sealed.keyRecord);
    expect(opened.eventBytes).toEqual(sealed.eventBytes);
  }, 30_000);

  it("refuses a wrong code, a changed kit, and an out-of-range cost", async () => {
    const ana = await newMember();
    const code = await createRecoveryCode();
    const kit = await sealRecoveryKit({ code, device: ana.keys, projectKeys: [] });
    const other = await createRecoveryCode();
    await expect(openRecoveryKit({ code: other, kit })).rejects.toBeInstanceOf(CryptoVerifyError);
    await expect(
      openRecoveryKit({ code, kit: { ...kit, opslimit: kit.opslimit + 1 } }),
    ).rejects.toBeInstanceOf(CryptoVerifyError);
    await expect(
      openRecoveryKit({ code, kit: { ...kit, memlimit: 2 ** 40 } }),
    ).rejects.toBeInstanceOf(CryptoFormatError);
    await expect(openRecoveryKit({ code, kit: { ...kit, opslimit: 1000 } })).rejects.toBeInstanceOf(
      CryptoFormatError,
    );
  }, 30_000);

  it("rejects codes with the wrong length or characters", () => {
    expect(() => parseRecoveryCode("ABCD")).toThrow(CryptoFormatError);
    expect(() => parseRecoveryCode(`${"A".repeat(31)}1`)).toThrow(CryptoFormatError);
    expect(() => parseRecoveryCode("A".repeat(33))).toThrow(CryptoFormatError);
    expect(parseRecoveryCode("A".repeat(32))).toEqual(new Uint8Array(20));
  });
});
