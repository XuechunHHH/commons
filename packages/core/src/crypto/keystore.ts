// Where a device keeps its secrets: device keys and project keys. Stores are
// injected, so core stays browser-safe. The browser uses
// `IndexedDbSecretStore`; the daemon's file store (`~/.commons/keys.json`,
// mode 0600) belongs in the Node app (LLD-03) and implements this interface.

import { HASH_BYTES, parseDecryptedJson, utf8 } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import {
  type DeviceKeys,
  exportDeviceKeys,
  importDeviceKeys,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import { getSodium } from "./sodium.js";
import { checkBase64Url, checkEpoch, checkLength, checkProjectId } from "./validate.js";

/** A store of named secret byte strings. */
export interface SecretStore {
  get(name: string): Promise<Uint8Array | undefined>;
  put(name: string, value: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
}

/** The name device keys are stored under. */
export const DEVICE_KEYS_SECRET = "device-keys";

/** The name one project key is stored under. */
export async function projectKeySecretName(
  project: string,
  epoch: number,
  keyId: string,
): Promise<string> {
  checkProjectId(project);
  checkEpoch(epoch);
  await checkBase64Url(keyId, "keyId", HASH_BYTES);
  return `project-key/${project}/${epoch}/${keyId}`;
}

export async function saveDeviceKeys(store: SecretStore, keys: DeviceKeys): Promise<void> {
  const sodium = await getSodium();
  const bytes = canonicalBytes(await exportDeviceKeys(keys));
  try {
    await store.put(DEVICE_KEYS_SECRET, bytes);
  } finally {
    sodium.memzero(bytes);
  }
}

/** Loads and checks device keys, or returns undefined if none are stored. */
export async function loadDeviceKeys(store: SecretStore): Promise<DeviceKeys | undefined> {
  const sodium = await getSodium();
  const bytes = await store.get(DEVICE_KEYS_SECRET);
  if (bytes === undefined) {
    return undefined;
  }
  try {
    return await importDeviceKeys(parseDecryptedJson(bytes, "stored device keys"));
  } finally {
    sodium.memzero(bytes);
  }
}

export async function saveProjectKey(
  store: SecretStore,
  project: string,
  epoch: number,
  keyId: string,
  key: Uint8Array,
): Promise<void> {
  checkLength(key, SYMMETRIC_KEY_BYTES, "project key");
  await store.put(await projectKeySecretName(project, epoch, keyId), key);
}

export async function loadProjectKey(
  store: SecretStore,
  project: string,
  epoch: number,
  keyId: string,
): Promise<Uint8Array | undefined> {
  const key = await store.get(await projectKeySecretName(project, epoch, keyId));
  if (key !== undefined) {
    checkLength(key, SYMMETRIC_KEY_BYTES, "project key");
  }
  return key;
}

/** Keeps secrets in memory only. For tests and short-lived tools. */
export class InMemorySecretStore implements SecretStore {
  readonly #values = new Map<string, Uint8Array>();

  async get(name: string): Promise<Uint8Array | undefined> {
    const value = this.#values.get(name);
    return value === undefined ? undefined : value.slice();
  }

  async put(name: string, value: Uint8Array): Promise<void> {
    this.#values.set(name, value.slice());
  }

  async delete(name: string): Promise<void> {
    const sodium = await getSodium();
    const value = this.#values.get(name);
    if (value !== undefined) {
      sodium.memzero(value);
    }
    this.#values.delete(name);
  }
}

/** Associated data for a stored secret: its name, so records cannot be swapped. */
export function secretAssociatedData(name: string): Uint8Array {
  return utf8(`commons/secret/v1/${name}`);
}
