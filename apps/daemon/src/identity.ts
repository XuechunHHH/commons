// This device's member identity. Until LLD-05 adds device keys, it is a
// placeholder: a random member id in ~/.commons/identity.json (mode 0600).
// Callers use the DeviceIdentityStore interface, so LLD-05 can replace the
// file without changing them.

import { randomBytes } from "node:crypto";
import { isWellFormedString, MAX_NAME_LENGTH, MEMBER_ID_PATTERN } from "@commons/core";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";

/** Who this device writes as. */
export type DeviceIdentity = {
  /** The member id every event from this device carries as `author`. */
  memberId: string;
  /** The name shown to teammates. */
  name: string;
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

/** A member name, trimmed, or MemberNameError. */
export function checkMemberName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > MAX_NAME_LENGTH || !isWellFormedString(trimmed)) {
    throw new MemberNameError(`A name must be 1 to ${MAX_NAME_LENGTH} characters, not blank.`);
  }
  return trimmed;
}

/** Thrown when identity.json exists but is not a valid identity. */
export class IdentityFileError extends Error {
  override readonly name = "IdentityFileError";
}

const MEMBER_ID_BYTES = 16;

/** A random member id: 16 random bytes as base64url, 22 characters. */
export function randomMemberId(): string {
  return randomBytes(MEMBER_ID_BYTES).toString("base64url");
}

/** The placeholder identity: a random member id, no keys. */
export class PlaceholderIdentityStore implements DeviceIdentityStore {
  readonly #home: CommonsHome;

  constructor(home: CommonsHome) {
    this.#home = home;
  }

  async load(): Promise<DeviceIdentity | undefined> {
    const value = await readJsonFile(this.#home.identityFile);
    if (value === undefined) {
      return undefined;
    }
    const record = value as Partial<DeviceIdentity> | null;
    if (
      typeof record?.memberId !== "string" ||
      !MEMBER_ID_PATTERN.test(record.memberId) ||
      typeof record.name !== "string" ||
      record.name.trim() === ""
    ) {
      throw new IdentityFileError(
        `${this.#home.identityFile} is not a valid identity. Move it away and run "commons connect" again.`,
      );
    }
    return { memberId: record.memberId, name: record.name };
  }

  async loadOrCreate(name: string): Promise<DeviceIdentity> {
    const existing = await this.load();
    if (existing !== undefined) {
      return existing;
    }
    await this.#home.ensure();
    const identity = { memberId: randomMemberId(), name: checkMemberName(name) };
    await writePrivateJson(this.#home.identityFile, { ...identity, kind: "placeholder" });
    return identity;
  }

  async rename(name: string): Promise<DeviceIdentity> {
    const existing = await this.load();
    if (existing === undefined) {
      return this.loadOrCreate(name);
    }
    const identity = { memberId: existing.memberId, name: checkMemberName(name) };
    await writePrivateJson(this.#home.identityFile, { ...identity, kind: "placeholder" });
    return identity;
  }
}
