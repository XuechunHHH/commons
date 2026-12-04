// The relay manifest: the signing public keys a relay accepts envelopes from.
// It lists keys only, never names. An admin device signs each version, and
// each version carries the hash of the one before it.

import {
  blake2b256,
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  HASH_BYTES,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes, canonicalJson } from "./canonical.js";
import { type Envelope, parseEnvelope, verifyEnvelopeSignature } from "./envelope.js";
import { deviceIdOf, SIGN_PUBLIC_KEY_BYTES, SIGNATURE_BYTES, type SigningKeyPair } from "./keys.js";
import { getSodium } from "./sodium.js";
import { asRecord, checkBase64UrlId, checkString } from "./validate.js";

export const MANIFEST_VERSION = 1;
const MANIFEST_SIG_TAG = "commons/relay-manifest-sig/v1";

/**
 * An open invite: its signing public key, when it stops working (ms since the
 * Unix epoch), and the ID its bundle is stored under on the relay. The relay
 * deletes that bundle once the invite is spent or expired; until then, anyone
 * holding the link can read the bundle.
 */
export interface InviteEntry {
  readonly key: string;
  readonly expiresAt: number;
  readonly bundle: string;
}

export interface RelayManifestBody {
  readonly v: 1;
  readonly project: string;
  /** 1 for the first manifest, then one more than the previous. */
  readonly version: number;
  /** `manifestHash` of the previous manifest, or null for version 1. */
  readonly prev: string | null;
  /** Device keys allowed to sign the next manifest. Every admin is also in `devices`. */
  readonly admins: readonly string[];
  /** Signing public keys of current member devices. */
  readonly devices: readonly string[];
  readonly invites: readonly InviteEntry[];
}

export interface RelayManifest extends RelayManifestBody {
  /** The admin device key that signed this manifest. */
  readonly signer: string;
  readonly sig: string;
}

export interface ManifestContents {
  readonly admins: readonly string[];
  readonly devices: readonly string[];
  readonly invites: readonly InviteEntry[];
}

/** The first manifest of a project. `signer` must be one of `admins`. */
export function createGenesisManifest(
  project: string,
  contents: ManifestContents,
  signer: SigningKeyPair,
): Promise<RelayManifest> {
  return signManifest({ project, version: 1, prev: null, ...contents }, signer);
}

/** The manifest after `previous`. `signer` must be an admin of `previous`. */
export async function createNextManifest(
  previous: RelayManifest,
  contents: ManifestContents,
  signer: SigningKeyPair,
): Promise<RelayManifest> {
  return signManifest(
    {
      project: previous.project,
      version: previous.version + 1,
      prev: await manifestHash(previous),
      ...contents,
    },
    signer,
  );
}

async function signManifest(
  fields: Omit<RelayManifestBody, "v">,
  signer: SigningKeyPair,
): Promise<RelayManifest> {
  const sodium = await getSodium();
  const body = normalizeBody({ v: MANIFEST_VERSION, ...fields });
  const signerId = await deviceIdOf(signer.publicKey);
  const digest = await manifestDigest(body, signerId);
  const sig = sodium.crypto_sign_detached(digest, signer.secretKey);
  return { ...body, signer: signerId, sig: await toBase64Url(sig) };
}

/** BLAKE2b-256 of the whole signed manifest's canonical JSON, base64url. */
export async function manifestHash(manifest: RelayManifest): Promise<string> {
  return toBase64Url(await blake2b256(canonicalBytes(manifest)));
}

/**
 * Checks that `next` may follow `previous`: a valid signature by an admin of
 * `previous`, the same project, the next version number, and the hash of
 * `previous`. With no previous manifest, `next` must be version 1 and signed
 * by one of its own admins. Throws `CryptoVerifyError` otherwise.
 */
export async function verifyManifest(
  untrusted: RelayManifest,
  previous: RelayManifest | null,
): Promise<void> {
  const sodium = await getSodium();
  const next = await parseManifest(untrusted);
  const body = normalizeBody(next);
  if (canonicalJson(body) !== canonicalJson(bodyOf(next))) {
    throw new CryptoVerifyError("manifest lists are not sorted and unique");
  }
  const signerKey = await fromBase64Url(next.signer, "signer", SIGN_PUBLIC_KEY_BYTES);
  const sig = await fromBase64Url(next.sig, "sig", SIGNATURE_BYTES);
  const digest = await manifestDigest(body, next.signer);
  if (!sodium.crypto_sign_verify_detached(sig, digest, signerKey)) {
    throw new CryptoVerifyError("manifest signature does not verify");
  }
  if (previous === null) {
    if (next.version !== 1 || next.prev !== null) {
      throw new CryptoVerifyError("the first manifest must be version 1 with no previous hash");
    }
    if (!next.admins.includes(next.signer)) {
      throw new CryptoVerifyError("the first manifest must be signed by one of its admins");
    }
    return;
  }
  if (next.project !== previous.project) {
    throw new CryptoVerifyError("manifest is for another project");
  }
  if (next.version !== previous.version + 1) {
    throw new CryptoVerifyError("manifest version does not follow the previous one");
  }
  if (next.prev !== (await manifestHash(previous))) {
    throw new CryptoVerifyError("manifest does not chain to the previous one");
  }
  if (!previous.admins.includes(next.signer)) {
    throw new CryptoVerifyError("manifest is not signed by an admin of the previous one");
  }
}

/** Checks the shape of an untrusted manifest. Does not check its signature. */
export async function parseManifest(value: unknown): Promise<RelayManifest> {
  const record = asRecord(value, "manifest");
  if (record.v !== MANIFEST_VERSION) {
    throw new CryptoFormatError("unsupported manifest version");
  }
  const version = record.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new CryptoFormatError("manifest version must be a positive integer");
  }
  const prev = record.prev === null ? null : checkString(record.prev, "prev");
  const manifest: RelayManifest = {
    v: MANIFEST_VERSION,
    project: checkBase64UrlId(record.project, "project"),
    version,
    prev,
    admins: await keyList(record.admins, "admins"),
    devices: await keyList(record.devices, "devices"),
    invites: await inviteList(record.invites),
    signer: checkString(record.signer, "signer"),
    sig: checkString(record.sig, "sig"),
  };
  return manifest;
}

export type GateResult =
  | { readonly accepted: true; readonly via: "device" }
  | {
      readonly accepted: true;
      readonly via: "invite";
      /** The invite key, now spent. Persist it before storing or forwarding the envelope. */
      readonly invite: string;
      /** The invite bundle to delete now, so the link no longer gives the project key. */
      readonly bundle: string;
    }
  | { readonly accepted: false; readonly reason: string };

/**
 * What a relay runs on each incoming envelope. It holds the latest verified
 * manifest and the invite keys already used. An envelope is accepted only if
 * its signature verifies against a device key in the manifest, or against an
 * open, unexpired, unused invite key, which is then spent. A spent invite
 * stays spent even if a later manifest still lists it.
 */
export class RelayGate {
  #manifest: RelayManifest;
  readonly #spent: Set<string>;

  private constructor(manifest: RelayManifest, spent: Iterable<string>) {
    this.#manifest = manifest;
    this.#spent = new Set(spent);
  }

  /** Starts a new project's gate from its genesis manifest. */
  static async create(genesis: unknown): Promise<RelayGate> {
    const manifest = await parseManifest(genesis);
    await verifyManifest(manifest, null);
    return new RelayGate(manifest, []);
  }

  /**
   * Resumes after a restart from the manifest this relay last accepted and
   * the invite keys it saw used. The caller vouches for `trusted`: it must
   * come from the relay's own storage, never from a client.
   */
  static async resume(trusted: unknown, spentInvites: Iterable<string>): Promise<RelayGate> {
    const manifest = await parseManifest(trusted);
    return new RelayGate(manifest, spentInvites);
  }

  get manifest(): RelayManifest {
    return this.#manifest;
  }

  /** Invite keys that have been used, to persist across restarts. */
  get spentInvites(): readonly string[] {
    return [...this.#spent].sort();
  }

  /** Replaces the manifest with the next one, after checking the chain. */
  async update(untrusted: unknown): Promise<void> {
    const previous = this.#manifest;
    const next = await parseManifest(untrusted);
    await verifyManifest(next, previous);
    if (this.#manifest !== previous) {
      throw new CryptoVerifyError("manifest changed during the update");
    }
    this.#manifest = next;
  }

  /** Decides whether to accept an envelope. `now` is ms since the Unix epoch. */
  async check(value: unknown, now: number): Promise<GateResult> {
    let envelope: Envelope;
    try {
      envelope = await parseEnvelope(value);
    } catch {
      return { accepted: false, reason: "malformed envelope" };
    }
    if (envelope.project !== this.#manifest.project) {
      return { accepted: false, reason: "envelope is for another project" };
    }
    if (!(await verifyEnvelopeSignature(envelope))) {
      return { accepted: false, reason: "signature does not verify" };
    }
    // No await below this line, so two envelopes signed by the same invite
    // key cannot both pass the spent check.
    const manifest = this.#manifest;
    if (manifest.devices.includes(envelope.device)) {
      return { accepted: true, via: "device" };
    }
    const invite = manifest.invites.find((entry) => entry.key === envelope.device);
    if (invite === undefined) {
      return { accepted: false, reason: "signer is not in the manifest" };
    }
    if (this.#spent.has(invite.key)) {
      return { accepted: false, reason: "invite already used" };
    }
    if (now >= invite.expiresAt) {
      return { accepted: false, reason: "invite expired" };
    }
    this.#spent.add(invite.key);
    return { accepted: true, via: "invite", invite: invite.key, bundle: invite.bundle };
  }

  /**
   * Invites in the current manifest that are spent or expired at `now`. The
   * relay deletes each one's bundle: expiry in the bundle is checked by the
   * joining client, so it does not stop a reader on its own.
   */
  closedInvites(now: number): InviteEntry[] {
    return this.#manifest.invites.filter(
      (entry) => this.#spent.has(entry.key) || now >= entry.expiresAt,
    );
  }
}

function bodyOf(manifest: RelayManifestBody): RelayManifestBody {
  return {
    v: manifest.v,
    project: manifest.project,
    version: manifest.version,
    prev: manifest.prev,
    admins: manifest.admins,
    devices: manifest.devices,
    invites: manifest.invites,
  };
}

/** Sorts and checks the lists, so one set of keys always signs the same way. */
function normalizeBody(manifest: RelayManifestBody): RelayManifestBody {
  const devices = sortedUnique(manifest.devices);
  const admins = sortedUnique(manifest.admins);
  for (const admin of admins) {
    if (!devices.includes(admin)) {
      throw new CryptoFormatError("every admin must also be a device");
    }
  }
  const invites = [...manifest.invites]
    .map((entry) => ({ key: entry.key, expiresAt: entry.expiresAt, bundle: entry.bundle }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 1; i < invites.length; i++) {
    if (invites[i]?.key === invites[i - 1]?.key) {
      throw new CryptoFormatError("an invite key is listed twice");
    }
  }
  for (const entry of invites) {
    if (devices.includes(entry.key)) {
      throw new CryptoFormatError("an invite key is also a device key");
    }
  }
  return { ...bodyOf(manifest), admins, devices, invites };
}

function sortedUnique(keys: readonly string[]): string[] {
  return [...new Set(keys)].sort();
}

function manifestDigest(body: RelayManifestBody, signer: string): Promise<Uint8Array> {
  return blake2b256(encodeFields(MANIFEST_SIG_TAG, [canonicalBytes({ ...body, signer })]));
}

async function keyList(value: unknown, field: string): Promise<string[]> {
  if (!Array.isArray(value)) {
    throw new CryptoFormatError(`${field} must be an array`);
  }
  const keys: string[] = [];
  for (const item of value) {
    const key = checkString(item, field);
    await fromBase64Url(key, field, SIGN_PUBLIC_KEY_BYTES);
    keys.push(key);
  }
  return keys;
}

async function inviteList(value: unknown): Promise<InviteEntry[]> {
  if (!Array.isArray(value)) {
    throw new CryptoFormatError("invites must be an array");
  }
  const invites: InviteEntry[] = [];
  for (const item of value) {
    const record = asRecord(item, "invite");
    const key = checkString(record.key, "invite key");
    await fromBase64Url(key, "invite key", SIGN_PUBLIC_KEY_BYTES);
    const expiresAt = record.expiresAt;
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
      throw new CryptoFormatError("invite expiresAt must be a non-negative integer");
    }
    const bundle = checkString(record.bundle, "invite bundle");
    await fromBase64Url(bundle, "invite bundle", HASH_BYTES);
    invites.push({ key, expiresAt, bundle });
  }
  return invites;
}
