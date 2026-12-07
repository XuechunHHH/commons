// This device's identity: its device keys (LLD-05) and the name teammates
// see. Both live in ~/.commons/keys.json (mode 0600), next to the project
// keys this device holds. The member id is derived from the signing key
// (`memberIdOf`), so it is the same on every peer.
//
// keys.json replaces the placeholder identity.json of earlier versions. A
// folder that still holds only identity.json is refused, not migrated: its
// member id was random, so nothing it wrote can be signed for (the same
// choice LLD-05 made for older formats, since no real data existed).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CRYPTO_SIZES,
  type DeviceKeys,
  deviceIdOf,
  generateDeviceKeys,
  isWellFormedString,
  loadDeviceKeys,
  loadProjectKey,
  MAX_NAME_LENGTH,
  memberIdOf,
  projectKeyId,
  type SecretStore,
  type SigningKeyPair,
  saveDeviceKeys,
  saveProjectKey,
} from "@commons/core";
import { type CommonsHome, PRIVATE_FILE_MODE, readJsonFile, writePrivateJson } from "./home.js";
import { isRunning } from "./processes.js";

/** Who this device writes as. */
export type DeviceIdentity = {
  /** The member id every event from this device carries as `author`: `memberIdOf` of its signing key. */
  memberId: string;
  /** This device's id in manifests: base64url of its signing key. */
  deviceId: string;
  /** The name shown to teammates. */
  name: string;
  keys: DeviceKeys;
};

/** Loads or creates this device's identity. */
export interface DeviceIdentityStore {
  load(): Promise<DeviceIdentity | undefined>;
  /** Returns the existing identity, or creates one with `name`. */
  loadOrCreate(name: string): Promise<DeviceIdentity>;
  /** Changes the name this device writes as. */
  rename(name: string): Promise<DeviceIdentity>;
}

/** Thrown for a member name that is blank or too long. */
export class MemberNameError extends Error {
  override readonly name = "MemberNameError";
}

/** Thrown when keys.json is damaged, or the folder holds an identity from an earlier version. */
export class IdentityFileError extends Error {
  override readonly name = "IdentityFileError";
}

/** A member name, trimmed, or MemberNameError. */
export function checkMemberName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > MAX_NAME_LENGTH || !isWellFormedString(trimmed)) {
    throw new MemberNameError(`A name must be 1 to ${MAX_NAME_LENGTH} characters, not blank.`);
  }
  return trimmed;
}

const SIGN_PUBLIC_KEY_BYTES = CRYPTO_SIZES.signPublicKey;
const SIGN_SECRET_KEY_BYTES = CRYPTO_SIZES.signSecretKey;

function inviteKeyName(project: string): string {
  return `invite-key/${project}`;
}

/** The version of keys.json. */
const KEY_FILE_VERSION = 1;

type KeyFile = { v: number; name: string; secrets: Record<string, string> };

/** How long a writer waits for another process's lock on keys.json. */
const KEY_LOCK_WAIT_MS = 10_000;

/** A lock with no readable owner and older than this was left by a process that died. */
const KEY_LOCK_STALE_MS = 30_000;

const KEY_LOCK_POLL_MS = 20;

/**
 * A `SecretStore` in keys.json: each secret as base64url, written with mode
 * 0600 through a temporary file, an fsync, and a rename. Every process and
 * every project shares the file, so each change reads, edits, and writes it
 * under a lock file (keys.json.lock), and no change is lost to another.
 */
export class KeyFileSecretStore implements SecretStore {
  readonly #home: CommonsHome;

  constructor(home: CommonsHome) {
    this.#home = home;
  }

  async get(name: string): Promise<Uint8Array | undefined> {
    const value = (await this.#read())?.secrets[name];
    return value === undefined ? undefined : new Uint8Array(Buffer.from(value, "base64url"));
  }

  async put(name: string, value: Uint8Array): Promise<void> {
    await this.#change((file) => {
      const next = file ?? { v: KEY_FILE_VERSION, name: "", secrets: {} };
      next.secrets[name] = Buffer.from(value).toString("base64url");
      return next;
    });
  }

  async delete(name: string): Promise<void> {
    await this.#change((file) => {
      if (file === undefined || !(name in file.secrets)) {
        return undefined;
      }
      delete file.secrets[name];
      return file;
    });
  }

  /** The name in keys.json, or undefined if there is no file. */
  async name(): Promise<string | undefined> {
    return (await this.#read())?.name;
  }

  async setName(name: string): Promise<void> {
    await this.#change((file) => {
      const next = file ?? { v: KEY_FILE_VERSION, name, secrets: {} };
      next.name = name;
      return next;
    });
  }

  // Reads, edits, and writes keys.json under the lock. `edit` returns undefined to write nothing.
  async #change(edit: (file: KeyFile | undefined) => KeyFile | undefined): Promise<void> {
    await this.#home.ensure();
    const lock = `${this.#home.keysFile}.lock`;
    const deadline = Date.now() + KEY_LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await open(lock, "wx", PRIVATE_FILE_MODE);
        await handle.writeFile(String(process.pid));
        await handle.close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        // A lock whose process is gone is taken over by a rename, which only
        // one waiter wins, so two never both think they hold it.
        const owner = Number(await readFile(lock, "utf8").catch(() => ""));
        const age = await stat(lock).then(
          (info) => Date.now() - info.mtimeMs,
          () => 0,
        );
        const dead =
          Number.isSafeInteger(owner) && owner > 0 ? !isRunning(owner) : age > KEY_LOCK_STALE_MS;
        if (dead) {
          const stale = `${lock}.${process.pid}.${randomBytes(6).toString("hex")}.stale`;
          if (
            await rename(lock, stale).then(
              () => true,
              () => false,
            )
          ) {
            await rm(stale, { force: true });
          }
          continue;
        }
        if (Date.now() > deadline) {
          throw new IdentityFileError(
            `Another Commons process holds ${lock}. If none is running, delete that file.`,
          );
        }
        await sleep(KEY_LOCK_POLL_MS);
      }
    }
    try {
      const next = edit(await this.#read());
      if (next !== undefined) {
        await writePrivateJson(this.#home.keysFile, next);
      }
    } finally {
      await rm(lock, { force: true });
    }
  }

  async #read(): Promise<KeyFile | undefined> {
    let value: Partial<KeyFile> | undefined;
    try {
      value = (await readJsonFile(this.#home.keysFile)) as Partial<KeyFile> | undefined;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new IdentityFileError(
          `${this.#home.keysFile} is damaged. Move it away and run "commons connect" again.`,
        );
      }
      throw error;
    }
    if (value === undefined) {
      return undefined;
    }
    if (
      value.v !== KEY_FILE_VERSION ||
      typeof value.name !== "string" ||
      typeof value.secrets !== "object" ||
      value.secrets === null
    ) {
      throw new IdentityFileError(
        `${this.#home.keysFile} is not a valid key file. Move it away and run "commons connect" again.`,
      );
    }
    return { v: value.v, name: value.name, secrets: { ...value.secrets } };
  }
}

/** This device's identity, from keys.json. */
export class KeyFileIdentityStore implements DeviceIdentityStore {
  readonly #home: CommonsHome;
  readonly secrets: KeyFileSecretStore;

  constructor(home: CommonsHome) {
    this.#home = home;
    this.secrets = new KeyFileSecretStore(home);
  }

  async load(): Promise<DeviceIdentity | undefined> {
    this.#refuseLegacy();
    const name = await this.secrets.name();
    // No name yet: keys.json was never finished, so a device is made afresh.
    if (name === undefined || name === "") {
      return undefined;
    }
    let keys: DeviceKeys | undefined;
    try {
      keys = await loadDeviceKeys(this.secrets);
    } catch {
      keys = undefined;
    }
    if (keys === undefined || name.trim() === "") {
      throw new IdentityFileError(
        `${this.#home.keysFile} has no valid device keys. Move it away and run "commons connect" again.`,
      );
    }
    return identityOf(name, keys);
  }

  async loadOrCreate(name: string): Promise<DeviceIdentity> {
    const existing = await this.load();
    if (existing !== undefined) {
      return existing;
    }
    const checked = checkMemberName(name);
    const keys = await generateDeviceKeys();
    // Keys first: a file with a name and no keys is refused, while keys with
    // no name yet are simply made again.
    await saveDeviceKeys(this.secrets, keys);
    await this.secrets.setName(checked);
    return identityOf(checked, keys);
  }

  async rename(name: string): Promise<DeviceIdentity> {
    const existing = await this.load();
    if (existing === undefined) {
      return this.loadOrCreate(name);
    }
    const checked = checkMemberName(name);
    await this.secrets.setName(checked);
    return { ...existing, name: checked };
  }

  /** Stores a project key this device holds. */
  async saveProjectKey(project: string, epoch: number, key: Uint8Array): Promise<string> {
    const keyId = await projectKeyId(project, epoch, key);
    await saveProjectKey(this.secrets, project, epoch, keyId, key);
    return keyId;
  }

  async loadProjectKey(
    project: string,
    epoch: number,
    keyId: string,
  ): Promise<Uint8Array | undefined> {
    return loadProjectKey(this.secrets, project, epoch, keyId);
  }

  /** Keeps the one-time invite key of a project this device is joining, until an admin lets it in. */
  async saveInviteKey(project: string, keys: SigningKeyPair): Promise<void> {
    const bytes = new Uint8Array(keys.publicKey.length + keys.secretKey.length);
    bytes.set(keys.publicKey, 0);
    bytes.set(keys.secretKey, keys.publicKey.length);
    await this.secrets.put(inviteKeyName(project), bytes);
  }

  async loadInviteKey(project: string): Promise<SigningKeyPair | undefined> {
    const bytes = await this.secrets.get(inviteKeyName(project));
    if (bytes === undefined || bytes.length !== SIGN_PUBLIC_KEY_BYTES + SIGN_SECRET_KEY_BYTES) {
      return undefined;
    }
    return {
      publicKey: bytes.slice(0, SIGN_PUBLIC_KEY_BYTES),
      secretKey: bytes.slice(SIGN_PUBLIC_KEY_BYTES),
    };
  }

  async deleteInviteKey(project: string): Promise<void> {
    await this.secrets.delete(inviteKeyName(project));
  }

  #refuseLegacy(): void {
    if (existsSync(this.#home.legacyIdentityFile) && !existsSync(this.#home.keysFile)) {
      throw new IdentityFileError(
        `${this.#home.root} holds a placeholder identity from an earlier version of Commons, which cannot sync. ` +
          'Move that folder away, then run "commons connect" again.',
      );
    }
  }
}

async function identityOf(name: string, keys: DeviceKeys): Promise<DeviceIdentity> {
  return {
    memberId: await memberIdOf(keys.sign.publicKey),
    deviceId: await deviceIdOf(keys.sign.publicKey),
    name,
    keys,
  };
}
