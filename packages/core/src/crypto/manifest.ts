// The relay manifest: the signing public keys a relay accepts envelopes from.
// It lists keys only, never names. An admin device signs each version, and
// each version carries the hash of the one before it. The project ID is the
// hash of the first manifest, so whoever holds the first manifest can prove
// the ID is theirs.

import {
  blake2b256,
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  HASH_BYTES,
  hashFieldsToId,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import {
  type DecodedEnvelope,
  decodeEnvelope,
  type Envelope,
  envelopeDigest,
  parseKeyRecord,
  verifyKeyRecord,
} from "./envelope.js";
import { deviceIdOf, SIGN_PUBLIC_KEY_BYTES, SIGNATURE_BYTES, type SigningKeyPair } from "./keys.js";
import { getSodium } from "./sodium.js";
import {
  asRecord,
  checkBase64Url,
  checkEpoch,
  checkProjectId,
  checkSortedKeys,
  checkTime,
  MAX_LIST_LENGTH,
} from "./validate.js";

export const MANIFEST_VERSION = 1;
/** Random bytes in the first manifest, so one admin can create many projects. */
export const PROJECT_SEED_BYTES = 16;
const MANIFEST_SIG_TAG = "commons/relay-manifest-sig/v1";
const PROJECT_ID_TAG = "commons/project-id/v1";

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
  /** The project ID: the hash of the first manifest (see `projectIdOf`). */
  readonly project: string;
  /** 1 for the first manifest, then one more than the previous. */
  readonly version: number;
  /** `manifestHash` of the previous manifest, or null for version 1. */
  readonly prev: string | null;
  /** 16 random bytes, base64url, in version 1 only; null after. */
  readonly seed: string | null;
  /**
   * The current key epoch: 0 in the first manifest, the same as the previous
   * manifest, or one more when this manifest rotates the project key.
   */
  readonly epoch: number;
  /**
   * The key ID of the project key for `epoch`, set by the manifest that
   * rotated to it. Null in epoch 0, whose key the project's creator chose
   * before the project ID existed. Writers seal new events with this key;
   * the relay's linear chain makes it the one key of its epoch.
   */
  readonly keyId: string | null;
  /** Device keys allowed to sign the next manifest. Every admin is also in `devices`. Sorted. */
  readonly admins: readonly string[];
  /** Signing public keys of current member devices. Sorted. */
  readonly devices: readonly string[];
  /** Open invites, sorted by key. */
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

export interface CreatedProject {
  readonly project: string;
  readonly genesis: RelayManifest;
}

/**
 * Creates a project: its first manifest, signed by `signer`, which must be
 * one of `admins`, and the project ID derived from it.
 */
export async function createProject(
  contents: ManifestContents,
  signer: SigningKeyPair,
): Promise<CreatedProject> {
  const sodium = await getSodium();
  return createProjectWith(contents, signer, sodium.randombytes_buf(PROJECT_SEED_BYTES));
}

/** `createProject` with a fixed seed. Not exported from the package: known-answer tests use it. */
export async function createProjectWith(
  contents: ManifestContents,
  signer: SigningKeyPair,
  seedBytes: Uint8Array,
): Promise<CreatedProject> {
  if (seedBytes.length !== PROJECT_SEED_BYTES) {
    throw new CryptoFormatError(`seed must be ${PROJECT_SEED_BYTES} bytes`);
  }
  const signerId = await deviceIdOf(signer.publicKey);
  const lists = normalizeContents(contents);
  const seed = await toBase64Url(seedBytes);
  const project = await projectIdOf({ seed, ...lists, signer: signerId });
  const genesis = await signManifest(
    { v: MANIFEST_VERSION, project, version: 1, prev: null, seed, epoch: 0, keyId: null, ...lists },
    signer,
  );
  return { project, genesis };
}

/**
 * The manifest after `previous`, in the same key epoch. `signer` must be an
 * admin of `previous`. To remove a member, use `rotateProjectKey`, which
 * makes the next manifest and the new epoch's key together.
 */
export async function createNextManifest(
  previous: RelayManifest,
  contents: ManifestContents,
  signer: SigningKeyPair,
): Promise<RelayManifest> {
  return createManifestAfter(previous, contents, signer, previous.epoch, previous.keyId);
}

/**
 * The manifest after `previous` with a given epoch and key ID. Not exported
 * from the package: `rotateProjectKey` uses it with the next epoch.
 */
export async function createManifestAfter(
  previous: RelayManifest,
  contents: ManifestContents,
  signer: SigningKeyPair,
  epoch: number,
  keyId: string | null,
): Promise<RelayManifest> {
  return signManifest(
    {
      v: MANIFEST_VERSION,
      project: previous.project,
      version: previous.version + 1,
      prev: await manifestHash(previous),
      seed: null,
      epoch,
      keyId,
      ...normalizeContents(contents),
    },
    signer,
  );
}

/**
 * BLAKE2b-256 over a domain tag and the canonical first manifest without its
 * `project` and `sig` (which depend on the ID), base64url.
 */
async function projectIdOf(fields: {
  readonly seed: string;
  readonly signer: string;
  readonly admins: readonly string[];
  readonly devices: readonly string[];
  readonly invites: readonly InviteEntry[];
}): Promise<string> {
  return hashFieldsToId(PROJECT_ID_TAG, [
    canonicalBytes({
      v: MANIFEST_VERSION,
      version: 1,
      prev: null,
      seed: fields.seed,
      epoch: 0,
      keyId: null,
      admins: fields.admins,
      devices: fields.devices,
      invites: fields.invites,
      signer: fields.signer,
    }),
  ]);
}

async function signManifest(
  body: RelayManifestBody,
  signer: SigningKeyPair,
): Promise<RelayManifest> {
  const sodium = await getSodium();
  const signerId = await deviceIdOf(signer.publicKey);
  const sig = sodium.crypto_sign_detached(await manifestDigest(body, signerId), signer.secretKey);
  const manifest = { ...body, signer: signerId, sig: await toBase64Url(sig) };
  // Fail at creation, not at the relay, on lists the parser would refuse.
  await parseManifest(manifest);
  return manifest;
}

/** BLAKE2b-256 of the signed manifest's canonical JSON, over the known fields only, base64url. */
export async function manifestHash(value: unknown): Promise<string> {
  const manifest = await parseManifest(value);
  return toBase64Url(await blake2b256(canonicalBytes(manifest)));
}

/**
 * Checks that a manifest may follow `previous`: signed by an admin of
 * `previous`, the same project, the next version, and the hash of `previous`.
 * With no previous manifest it must be version 1, signed by one of its own
 * admins, with a project ID equal to its own hash. The signer is checked
 * before the signature, so an unknown signer costs nothing. Throws
 * `CryptoFormatError` on a malformed manifest and `CryptoVerifyError` on a
 * failed check. Returns the parsed manifest.
 */
export async function verifyManifest(
  value: unknown,
  previous: RelayManifest | null,
): Promise<RelayManifest> {
  const sodium = await getSodium();
  const next = await parseManifest(value);
  if (previous === null) {
    if (next.version !== 1) {
      throw new CryptoVerifyError("the first manifest must be version 1");
    }
    if (!next.admins.includes(next.signer)) {
      throw new CryptoVerifyError("the first manifest must be signed by one of its admins");
    }
    const derived = await projectIdOf({
      seed: next.seed as string,
      signer: next.signer,
      admins: next.admins,
      devices: next.devices,
      invites: next.invites,
    });
    if (derived !== next.project) {
      throw new CryptoVerifyError("project ID is not the hash of the first manifest");
    }
  } else {
    if (!previous.admins.includes(next.signer)) {
      throw new CryptoVerifyError("manifest is not signed by an admin of the previous one");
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
    const sameEpoch = next.epoch === previous.epoch && next.keyId === previous.keyId;
    const rotated =
      next.epoch === previous.epoch + 1 && next.keyId !== null && next.keyId !== previous.keyId;
    if (!sameEpoch && !rotated) {
      throw new CryptoVerifyError(
        "manifest must keep the previous epoch and key ID, or rotate to the next epoch",
      );
    }
  }
  const signerKey = await fromBase64Url(next.signer, "signer", SIGN_PUBLIC_KEY_BYTES);
  const sig = await fromBase64Url(next.sig, "sig", SIGNATURE_BYTES);
  if (
    !sodium.crypto_sign_verify_detached(sig, await manifestDigest(next, next.signer), signerKey)
  ) {
    throw new CryptoVerifyError("manifest signature does not verify");
  }
  return next;
}

/**
 * Checks the shape of an untrusted manifest in one pass: each list at most
 * `MAX_LIST_LENGTH` entries, sorted and unique, every admin a device, and no
 * invite key that is also a device. Does not check the signature.
 */
export async function parseManifest(value: unknown): Promise<RelayManifest> {
  const record = asRecord(value, "manifest");
  if (record.v !== MANIFEST_VERSION) {
    throw new CryptoFormatError("unsupported manifest version");
  }
  const version = record.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new CryptoFormatError("manifest version must be a positive integer");
  }
  let prev: string | null;
  let seed: string | null;
  if (version === 1) {
    if (record.prev !== null) {
      throw new CryptoFormatError("the first manifest has no previous hash");
    }
    prev = null;
    seed = await checkBase64Url(record.seed, "seed", PROJECT_SEED_BYTES);
  } else {
    if (record.seed !== null) {
      throw new CryptoFormatError("only the first manifest has a seed");
    }
    seed = null;
    prev = await checkBase64Url(record.prev, "prev", HASH_BYTES);
  }
  const epoch = checkEpoch(record.epoch);
  const keyId =
    record.keyId === null ? null : await checkBase64Url(record.keyId, "keyId", HASH_BYTES);
  if (version === 1 && (epoch !== 0 || keyId !== null)) {
    throw new CryptoFormatError("the first manifest is epoch 0 with no key ID");
  }
  if (epoch > 0 && keyId === null) {
    throw new CryptoFormatError("a manifest after epoch 0 names its key ID");
  }
  const devices = await checkSortedKeys(record.devices, "devices", SIGN_PUBLIC_KEY_BYTES);
  const admins = await checkSortedKeys(record.admins, "admins", SIGN_PUBLIC_KEY_BYTES);
  const invites = await inviteList(record.invites);
  const deviceSet = new Set(devices);
  for (const admin of admins) {
    if (!deviceSet.has(admin)) {
      throw new CryptoFormatError("every admin must also be a device");
    }
  }
  for (const invite of invites) {
    if (deviceSet.has(invite.key)) {
      throw new CryptoFormatError("an invite key is also a device key");
    }
  }
  return {
    v: MANIFEST_VERSION,
    project: checkProjectId(record.project),
    version,
    prev,
    seed,
    epoch,
    keyId,
    admins,
    devices,
    invites,
    signer: await checkBase64Url(record.signer, "signer", SIGN_PUBLIC_KEY_BYTES),
    sig: await checkBase64Url(record.sig, "sig", SIGNATURE_BYTES),
  };
}

/** Why a relay refused an envelope or key record. */
export type RelayRejectReason =
  | "malformed"
  | "another project"
  | "signer is not in the manifest"
  | "invite already used"
  | "invite expired"
  | "signature does not verify";

export type RelayGateResult =
  | { readonly accepted: true; readonly via: "device" }
  | {
      readonly accepted: true;
      readonly via: "invite";
      /** The invite key, now spent. */
      readonly invite: string;
      /** The invite bundle to delete now, so the link no longer gives the project key. */
      readonly bundle: string;
    }
  | { readonly accepted: false; readonly reason: RelayRejectReason };

/** A spent invite key and its expiry, so the relay can forget it once it has expired. */
export interface SpentInvite {
  readonly key: string;
  readonly expiresAt: number;
}

/**
 * What a relay runs on each incoming envelope and key record. It holds the
 * latest verified manifest and the invite keys already used. An envelope is
 * accepted only if its signature verifies against a device key in the
 * manifest, or against an open, unexpired, unused invite key, which is then
 * spent. A spent invite stays spent even if a later manifest still lists it.
 */
export class RelayGate {
  #manifest: RelayManifest;
  #devices: ReadonlySet<string>;
  #invites: ReadonlyMap<string, InviteEntry>;
  readonly #spent: Map<string, number>;

  private constructor(manifest: RelayManifest, spent: readonly SpentInvite[]) {
    this.#manifest = manifest;
    this.#devices = new Set(manifest.devices);
    this.#invites = new Map(manifest.invites.map((entry) => [entry.key, entry]));
    this.#spent = new Map(spent.map((entry) => [entry.key, entry.expiresAt]));
  }

  /**
   * Starts a project's gate from its first manifest. Refuses a manifest whose
   * project ID is not its own hash, or not `project`.
   */
  static async create(project: string, genesis: unknown): Promise<RelayGate> {
    const manifest = await verifyManifest(genesis, null);
    if (manifest.project !== project) {
      throw new CryptoVerifyError("the first manifest is for another project");
    }
    return new RelayGate(manifest, []);
  }

  /**
   * Resumes after a restart from the stored chain of manifests, first to
   * last, and the stored spent invites. Every link and signature is checked
   * again, so storage that swapped or forged a manifest is caught. Storage
   * that drops the newest manifests or clears the spent list is not: keep
   * those somewhere the storage backend cannot change, or delete invite
   * bundles as soon as they are spent so a revived invite gives nothing.
   */
  static async resume(
    project: string,
    chain: readonly unknown[],
    spentInvites: readonly SpentInvite[],
  ): Promise<RelayGate> {
    const [first, ...rest] = chain;
    if (first === undefined) {
      throw new CryptoFormatError("the manifest chain is empty");
    }
    const gate = await RelayGate.create(project, first);
    for (const next of rest) {
      await gate.update(next);
    }
    for (const entry of spentInvites) {
      gate.#spent.set(entry.key, checkTime(entry.expiresAt, "expiresAt"));
    }
    return gate;
  }

  get manifest(): RelayManifest {
    return this.#manifest;
  }

  /** Spent invite keys, to persist across restarts. */
  get spentInvites(): SpentInvite[] {
    return [...this.#spent]
      .map(([key, expiresAt]) => ({ key, expiresAt }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /** Replaces the manifest with the next one, after checking the chain. */
  async update(untrusted: unknown): Promise<void> {
    const previous = this.#manifest;
    const next = await verifyManifest(untrusted, previous);
    if (this.#manifest !== previous) {
      throw new CryptoVerifyError("manifest changed during the update");
    }
    this.#manifest = next;
    this.#devices = new Set(next.devices);
    this.#invites = new Map(next.invites.map((entry) => [entry.key, entry]));
  }

  /**
   * Decides whether to accept an envelope. `now` is ms since the Unix epoch.
   * The signer is looked up before the signature is checked, so an unknown
   * signer costs a map lookup. When an invite is accepted, the relay must
   * store `spentInvites` durably before it stores or forwards the envelope,
   * then delete the returned bundle. Otherwise a crash in between lets the
   * invite work again.
   */
  async check(value: unknown, now: number): Promise<RelayGateResult> {
    let envelope: Envelope;
    let verified: boolean;
    const devices = this.#devices;
    const invites = this.#invites;
    try {
      const decoded = await decodeEnvelope(value);
      envelope = decoded.envelope;
      if (envelope.project !== this.#manifest.project) {
        return reject("another project");
      }
      const inviteBefore = invites.get(envelope.device);
      if (!devices.has(envelope.device)) {
        if (inviteBefore === undefined) {
          return reject("signer is not in the manifest");
        }
        if (this.#spent.has(inviteBefore.key)) {
          return reject("invite already used");
        }
        if (now >= inviteBefore.expiresAt) {
          return reject("invite expired");
        }
      }
      verified = await signatureVerifiesFor(decoded);
    } catch {
      return reject("malformed");
    }
    if (!verified) {
      return reject("signature does not verify");
    }
    if (devices.has(envelope.device)) {
      return { accepted: true, via: "device" };
    }
    // The checks are repeated after the await, with no await between them and
    // the mark, so two envelopes signed by one invite key cannot both pass.
    const invite = invites.get(envelope.device) as InviteEntry;
    if (this.#spent.has(invite.key)) {
      return reject("invite already used");
    }
    this.#spent.set(invite.key, invite.expiresAt);
    return { accepted: true, via: "invite", invite: invite.key, bundle: invite.bundle };
  }

  /**
   * Decides whether to keep a key record: signed by its own device, for this
   * project, and that device is a device or invite key in the manifest.
   */
  async checkKeyRecord(value: unknown): Promise<boolean> {
    try {
      const record = await parseKeyRecord(value);
      const known = this.#devices.has(record.device) || this.#invites.has(record.device);
      return known && (await verifyKeyRecord(record, this.#manifest.project));
    } catch {
      return false;
    }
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

  /**
   * Forgets spent invites that have expired and are no longer in the
   * manifest, so the spent list does not grow forever. An expired invite is
   * refused anyway while the manifest lists it.
   */
  pruneSpentInvites(now: number): void {
    for (const [key, expiresAt] of this.#spent) {
      if (now >= expiresAt && !this.#invites.has(key)) {
        this.#spent.delete(key);
      }
    }
  }
}

function reject(reason: RelayRejectReason): RelayGateResult {
  return { accepted: false, reason };
}

async function signatureVerifiesFor(decoded: DecodedEnvelope): Promise<boolean> {
  const sodium = await getSodium();
  const digest = await envelopeDigest(decoded.envelope, decoded.nonce, decoded.ciphertext);
  return sodium.crypto_sign_verify_detached(decoded.sig, digest, decoded.deviceKey);
}

/** Sorts the lists and drops duplicate keys, so one set of keys always signs the same way. */
function normalizeContents(contents: ManifestContents): ManifestContents {
  const sorted = (keys: readonly string[]) => [...new Set(keys)].sort();
  const invites = contents.invites
    .map((entry) => ({ key: entry.key, expiresAt: entry.expiresAt, bundle: entry.bundle }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { admins: sorted(contents.admins), devices: sorted(contents.devices), invites };
}

function manifestDigest(body: RelayManifestBody, signer: string): Promise<Uint8Array> {
  return blake2b256(
    encodeFields(MANIFEST_SIG_TAG, [
      canonicalBytes({
        v: body.v,
        project: body.project,
        version: body.version,
        prev: body.prev,
        seed: body.seed,
        epoch: body.epoch,
        keyId: body.keyId,
        admins: body.admins,
        devices: body.devices,
        invites: body.invites,
        signer,
      }),
    ]),
  );
}

async function inviteList(value: unknown): Promise<InviteEntry[]> {
  if (!Array.isArray(value)) {
    throw new CryptoFormatError("invites must be an array");
  }
  if (value.length > MAX_LIST_LENGTH) {
    throw new CryptoFormatError(`invites has more than ${MAX_LIST_LENGTH} entries`);
  }
  const invites: InviteEntry[] = [];
  let previous: string | undefined;
  for (const item of value) {
    const record = asRecord(item, "invite");
    const key = await checkBase64Url(record.key, "invite key", SIGN_PUBLIC_KEY_BYTES);
    if (previous !== undefined && key <= previous) {
      throw new CryptoFormatError("invites must be sorted by key and unique");
    }
    previous = key;
    invites.push({
      key,
      expiresAt: checkTime(record.expiresAt, "invite expiresAt"),
      bundle: await checkBase64Url(record.bundle, "invite bundle", HASH_BYTES),
    });
  }
  return invites;
}
