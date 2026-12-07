// Key rotation: a new random project key for the next epoch, sealed with
// crypto_box_seal to each remaining device's box key. A removed member's
// devices are left out, so they cannot read events of the new epoch.
//
// crypto_box_seal does not say who sealed a box: anyone who knows a box
// public key can seal a key of their choosing to it. So an admin device
// signs the whole rotation, and the rotation names the relay manifest that
// carries its epoch and key ID. A device opens its box only after checking
// that the manifest follows the previous one (so its signer is an admin of
// the previous manifest), that the rotation matches the manifest, and that
// the boxes go to exactly the manifest's devices. The relay accepts one
// manifest per version, so each epoch has one key: a second rotation to the
// same epoch, even by an admin being removed, matches no accepted manifest.

import { compareCodeUnits } from "../canonical.js";
import {
  blake2b256,
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  HASH_BYTES,
  parseDecryptedJson,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import {
  BOX_KEY_BYTES,
  type BoxKeyPair,
  checkSigningKeyLengths,
  deviceIdOf,
  projectKeyId,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  type SigningKeyPair,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import {
  createManifestAfter,
  type ManifestContents,
  manifestHash,
  type RelayManifest,
  verifyManifest,
} from "./manifest.js";
import { getSodium } from "./sodium.js";
import {
  asRecord,
  checkBase64Url,
  checkDerivedProjectId,
  checkEpoch,
  checkLength,
  checkString,
  MAX_LIST_LENGTH,
} from "./validate.js";

export const KEY_ROTATION_VERSION = 1;
const SEALED_KEY_VERSION = 1;
const ROTATION_SIG_TAG = "commons/key-rotation-sig/v1";
/** A sealed box adds an ephemeral public key and a tag to the payload. */
const SEAL_OVERHEAD_BYTES = 48;
/** Sealed payloads are small; this bounds a planted one. */
const MAX_SEALED_BYTES = 1024;

export interface RotationRecipient {
  /** The device ID (signing public key, base64url). */
  readonly device: string;
  readonly boxPublicKey: Uint8Array;
}

/** The new project key, sealed to one device. */
export interface SealedProjectKey {
  readonly device: string;
  readonly sealed: string;
}

/** What goes into the `KeyRotated` event, signed by an admin device. */
export interface KeyRotation {
  readonly v: 1;
  readonly project: string;
  readonly epoch: number;
  /** The key ID of the new project key. */
  readonly keyId: string;
  /** `manifestHash` of the relay manifest that rotates to this epoch and key ID. */
  readonly manifest: string;
  /** Sorted by device, one per device. */
  readonly sealedKeys: readonly SealedProjectKey[];
  /** The admin device that signed the rotation. */
  readonly signer: string;
  readonly sig: string;
}

export interface RotateProjectKeyInput {
  /** The manifest in force now. The rotation moves to its epoch plus one. */
  readonly previous: RelayManifest;
  /** The next manifest's lists, without the removed devices. */
  readonly contents: ManifestContents;
  /** One per device in `contents.devices`, exactly. */
  readonly recipients: readonly RotationRecipient[];
  /** An admin device of `previous`. */
  readonly signer: SigningKeyPair;
}

export interface RotatedProjectKey {
  /** Publish to the relay, then the rotation. */
  readonly manifest: RelayManifest;
  readonly rotation: KeyRotation;
  readonly projectKey: Uint8Array;
}

/**
 * Removes devices and rotates the key in one step: makes the next epoch's
 * project key, the next relay manifest naming its key ID, and the rotation
 * that seals the key to each of that manifest's devices and names the
 * manifest. Each sealed payload names the project, epoch, key ID, and device,
 * so a box cannot be replayed into another slot. Writers seal new events
 * with the key ID of the newest manifest.
 */
export async function rotateProjectKey(input: RotateProjectKeyInput): Promise<RotatedProjectKey> {
  const sodium = await getSodium();
  const project = input.previous.project;
  const epoch = input.previous.epoch + 1;
  // The input checks that need no manifest come first, before any key exists.
  checkSigningKeyLengths(input.signer);
  checkDerivedProjectId(project);
  checkEpoch(epoch);
  if (input.recipients.length > MAX_LIST_LENGTH) {
    throw new CryptoFormatError(`a rotation has at most ${MAX_LIST_LENGTH} recipients`);
  }
  const recipients = [...input.recipients].sort((a, b) => compareCodeUnits(a.device, b.device));
  for (let i = 0; i < recipients.length; i++) {
    const recipient = recipients[i] as RotationRecipient;
    checkLength(recipient.boxPublicKey, BOX_KEY_BYTES, "box public key");
    await checkBase64Url(recipient.device, "device", SIGN_PUBLIC_KEY_BYTES);
    if (i > 0 && recipients[i - 1]?.device === recipient.device) {
      throw new CryptoFormatError("a device is listed twice");
    }
  }
  const projectKey = sodium.randombytes_buf(SYMMETRIC_KEY_BYTES);
  // The new key leaves only in the result: on any throw it is wiped.
  try {
    const keyId = await projectKeyId(project, epoch, projectKey);
    const manifest = await createManifestAfter(
      input.previous,
      input.contents,
      input.signer,
      epoch,
      keyId,
    );
    if (!sameDevices(manifest.devices, recipients)) {
      throw new CryptoFormatError("recipients must be exactly the next manifest's devices");
    }
    const sealedKeys: SealedProjectKey[] = [];
    for (const recipient of recipients) {
      const payload = await sealedKeyPayload(project, epoch, keyId, recipient.device, projectKey);
      try {
        const sealed = sodium.crypto_box_seal(payload, recipient.boxPublicKey);
        sealedKeys.push({ device: recipient.device, sealed: await toBase64Url(sealed) });
      } finally {
        sodium.memzero(payload);
      }
    }
    const signer = await deviceIdOf(input.signer.publicKey);
    const body = {
      v: KEY_ROTATION_VERSION,
      project,
      epoch,
      keyId,
      manifest: await manifestHash(manifest),
      sealedKeys,
      signer,
    } as const;
    const sig = sodium.crypto_sign_detached(await rotationDigest(body), input.signer.secretKey);
    return { manifest, rotation: { ...body, sig: await toBase64Url(sig) }, projectKey };
  } catch (error) {
    sodium.memzero(projectKey);
    throw error;
  }
}

function sameDevices(devices: readonly string[], recipients: readonly { device: string }[]) {
  return (
    devices.length === recipients.length &&
    devices.every((device, i) => recipients[i]?.device === device)
  );
}

/**
 * The bytes sealed to one device. Not exported from the package: the
 * known-answer tests pin it, because the sealed box itself is randomized.
 */
export async function sealedKeyPayload(
  project: string,
  epoch: number,
  keyId: string,
  device: string,
  projectKey: Uint8Array,
): Promise<Uint8Array> {
  return canonicalBytes({
    v: SEALED_KEY_VERSION,
    project,
    epoch,
    keyId,
    device,
    projectKey: await toBase64Url(projectKey),
  });
}

/** The manifests a rotation is checked against. */
export interface RotationContext {
  /** The manifest in force before the rotation: the relay's previous version. */
  readonly previous: RelayManifest;
  /** The manifest that rotated to the new epoch: the relay's next version. */
  readonly manifest: unknown;
}

/**
 * Checks a rotation against the manifest it names: the manifest follows
 * `previous` (so its signer is an admin of `previous`), it moves to the
 * rotation's epoch and key ID, the rotation names its hash and has its
 * signer, the boxes go to exactly its devices, and the signature verifies.
 * Returns the parsed rotation. Throws `CryptoVerifyError` on any mismatch.
 */
export async function verifyKeyRotation(
  value: unknown,
  context: RotationContext,
): Promise<KeyRotation> {
  const sodium = await getSodium();
  // A malformed rotation or manifest throws CryptoFormatError, and a
  // manifest that does not follow the one before it CryptoVerifyError, as
  // before; the checks of the rotation itself throw KeyRotationError.
  const rotation = await parseKeyRotation(value);
  const manifest = await verifyManifest(context.manifest, context.previous);
  if (rotation.project !== manifest.project) {
    throw new KeyRotationError("another-project", "rotation is for another project");
  }
  if (rotation.signer !== manifest.signer) {
    throw new KeyRotationError(
      "signer-is-not-manifest-signer",
      "rotation is not signed by the admin who signed its manifest",
    );
  }
  if (
    rotation.manifest !== (await manifestHash(manifest)) ||
    manifest.epoch !== context.previous.epoch + 1 ||
    rotation.epoch !== manifest.epoch ||
    rotation.keyId !== manifest.keyId
  ) {
    throw new KeyRotationError(
      "does-not-match-manifest",
      "rotation does not match the manifest that rotates to its epoch",
    );
  }
  if (!sameDevices(manifest.devices, rotation.sealedKeys)) {
    throw new KeyRotationError(
      "wrong-recipients",
      "rotation does not seal the key to exactly the manifest's devices",
    );
  }
  const signerKey = await fromBase64Url(rotation.signer, "signer", SIGN_PUBLIC_KEY_BYTES);
  const sig = await fromBase64Url(rotation.sig, "sig", SIGNATURE_BYTES);
  if (!sodium.crypto_sign_verify_detached(sig, await rotationDigest(rotation), signerKey)) {
    throw new KeyRotationError("bad-signature", "rotation signature does not verify");
  }
  return rotation;
}

/** Why `verifyKeyRotation` refused a rotation: one fixed reason per check. */
export type KeyRotationRefusal =
  | "another-project"
  | "signer-is-not-manifest-signer"
  | "does-not-match-manifest"
  | "wrong-recipients"
  | "bad-signature";

/**
 * Thrown by `verifyKeyRotation`. A `CryptoVerifyError`, as before, with the
 * check that failed in `reason`, so callers can say which without parsing
 * the message.
 */
export class KeyRotationError extends CryptoVerifyError {
  override readonly name: string = "KeyRotationError";
  readonly reason: KeyRotationRefusal;

  constructor(reason: KeyRotationRefusal, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface OpenRotatedKeyInput extends RotationContext {
  readonly rotation: unknown;
  /** This device's ID. */
  readonly device: string;
  readonly boxKeys: BoxKeyPair;
}

/**
 * Verifies the rotation against its manifest (`verifyKeyRotation`), then
 * finds this device's sealed key and opens it. Throws `CryptoVerifyError` if
 * the rotation does not verify, there is no box for this device (it was
 * removed), the box does not open, or what it holds does not match.
 */
export async function openRotatedProjectKey(input: OpenRotatedKeyInput): Promise<Uint8Array> {
  const sodium = await getSodium();
  const rotation = await verifyKeyRotation(input.rotation, input);
  const mine = rotation.sealedKeys.find((entry) => entry.device === input.device);
  if (mine === undefined) {
    throw new CryptoVerifyError("no key was sealed to this device");
  }
  let payload: Uint8Array;
  try {
    payload = sodium.crypto_box_seal_open(
      await fromBase64Url(mine.sealed, "sealed"),
      input.boxKeys.publicKey,
      input.boxKeys.secretKey,
    );
  } catch {
    throw new CryptoVerifyError("sealed project key does not open");
  }
  let record: Record<string, unknown>;
  try {
    record = asRecord(parseDecryptedJson(payload, "sealed project key"), "sealed project key");
  } catch {
    throw new CryptoVerifyError("sealed project key does not open");
  } finally {
    sodium.memzero(payload);
  }
  if (
    record.v !== SEALED_KEY_VERSION ||
    record.project !== rotation.project ||
    record.epoch !== rotation.epoch ||
    record.keyId !== rotation.keyId ||
    record.device !== input.device
  ) {
    throw new CryptoVerifyError("sealed project key does not match the rotation");
  }
  let projectKey: Uint8Array;
  try {
    projectKey = await fromBase64Url(record.projectKey, "projectKey", SYMMETRIC_KEY_BYTES);
  } catch {
    throw new CryptoVerifyError("sealed project key does not open");
  }
  if ((await projectKeyId(rotation.project, rotation.epoch, projectKey)) !== rotation.keyId) {
    sodium.memzero(projectKey);
    throw new CryptoVerifyError("sealed project key does not have the rotation's key ID");
  }
  return projectKey;
}

/** Checks the shape of an untrusted rotation. Does not check its signature. */
export async function parseKeyRotation(value: unknown): Promise<KeyRotation> {
  const record = asRecord(value, "key rotation");
  if (record.v !== KEY_ROTATION_VERSION) {
    throw new CryptoFormatError("unsupported key rotation version");
  }
  if (!Array.isArray(record.sealedKeys) || record.sealedKeys.length > MAX_LIST_LENGTH) {
    throw new CryptoFormatError(`sealedKeys must be an array of at most ${MAX_LIST_LENGTH}`);
  }
  const sealedKeys: SealedProjectKey[] = [];
  let previous: string | undefined;
  for (const item of record.sealedKeys) {
    const entry = asRecord(item, "sealed key");
    const device = await checkBase64Url(entry.device, "device", SIGN_PUBLIC_KEY_BYTES);
    if (previous !== undefined && device <= previous) {
      throw new CryptoFormatError("sealedKeys must be sorted by device and unique");
    }
    previous = device;
    const sealed = checkString(entry.sealed, "sealed");
    const length = (await fromBase64Url(sealed, "sealed")).length;
    if (length <= SEAL_OVERHEAD_BYTES || length > MAX_SEALED_BYTES) {
      throw new CryptoFormatError("sealed has the wrong length");
    }
    sealedKeys.push({ device, sealed });
  }
  return {
    v: KEY_ROTATION_VERSION,
    project: checkDerivedProjectId(record.project),
    epoch: checkEpoch(record.epoch),
    keyId: await checkBase64Url(record.keyId, "keyId", HASH_BYTES),
    manifest: await checkBase64Url(record.manifest, "manifest", HASH_BYTES),
    sealedKeys,
    signer: await checkBase64Url(record.signer, "signer", SIGN_PUBLIC_KEY_BYTES),
    sig: await checkBase64Url(record.sig, "sig", SIGNATURE_BYTES),
  };
}

/** BLAKE2b-256 over every rotation field except the signature. Not exported from the package. */
export function rotationDigest(rotation: Omit<KeyRotation, "sig">): Promise<Uint8Array> {
  return blake2b256(
    encodeFields(ROTATION_SIG_TAG, [
      canonicalBytes({
        v: rotation.v,
        project: rotation.project,
        epoch: rotation.epoch,
        keyId: rotation.keyId,
        manifest: rotation.manifest,
        sealedKeys: rotation.sealedKeys.map((entry) => ({
          device: entry.device,
          sealed: entry.sealed,
        })),
        signer: rotation.signer,
      }),
    ]),
  );
}
