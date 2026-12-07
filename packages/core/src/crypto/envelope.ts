// The encrypted, signed envelope that carries one event, and the signed key
// record that holds the event's key. They are stored apart: deleting the key
// record retracts the event without touching the envelope.

import {
  blake2b256,
  CryptoFormatError,
  CryptoVerifyError,
  concatBytes,
  encodeFields,
  fromBase64Url,
  fromUtf8,
  HASH_BYTES,
  jsonDepth,
  MAX_JSON_DEPTH,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import {
  checkSigningKeyLengths,
  deviceIdOf,
  projectKeyId,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  type SigningKeyPair,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import { getSodium } from "./sodium.js";
import { projectSubkey, wipeSubkey } from "./subkeys.js";
import {
  asRecord,
  checkBase64Url,
  checkEpoch,
  checkEventId,
  checkLength,
  checkMemberId,
  checkProjectId,
  checkString,
} from "./validate.js";

export const ENVELOPE_VERSION = 1;
/**
 * Version 2 wraps the event key with the project key's `eventKeyWrap`
 * subkey, not the project key itself. Version 1 is no longer read.
 */
export const KEY_RECORD_VERSION = 2;
/** XChaCha20-Poly1305 nonce length, in bytes. Random nonces this long never repeat in practice. */
export const AEAD_NONCE_BYTES = 24;
/** Poly1305 tag length, in bytes. */
export const AEAD_TAG_BYTES = 16;
/** The largest canonical event this module seals or opens, in bytes. */
export const MAX_EVENT_BYTES = 1024 * 1024;
/** A wrapped event key: nonce, then the encrypted 32-byte key and its tag. */
const WRAPPED_KEY_BYTES = AEAD_NONCE_BYTES + SYMMETRIC_KEY_BYTES + AEAD_TAG_BYTES;

/** Domain tags. Each use of a key or signature gets its own, so they never cross. */
const EVENT_AD_TAG = "commons/event-ad/v1";
const ENVELOPE_SIG_TAG = "commons/envelope-sig/v1";
const KEY_RECORD_AD_TAG = "commons/key-record-ad/v2";
const KEY_RECORD_SIG_TAG = "commons/key-record-sig/v2";

/**
 * One encrypted event. Binary fields are unpadded base64url.
 *
 * - `keyId` names the project key of `epoch` that wraps the event key.
 * - `ciphertext` is XChaCha20-Poly1305 of the canonical event bytes under the
 *   event key, with associated data binding project, epoch, key ID, and event ID.
 * - `sig` is Ed25519, by `device`, over BLAKE2b-256 of every other field.
 */
export interface Envelope {
  readonly v: 1;
  readonly project: string;
  readonly epoch: number;
  readonly keyId: string;
  readonly eventId: string;
  /** Member ID of the author. */
  readonly author: string;
  /** Signing public key of the device (or invite key) that signed the envelope. */
  readonly device: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly sig: string;
}

/**
 * An event key, encrypted with the project key `keyId` of `epoch`, and signed
 * by the same device as the envelope, so no one else can write a key record
 * for the event.
 */
export interface KeyRecord {
  readonly v: 2;
  readonly eventId: string;
  readonly epoch: number;
  readonly keyId: string;
  readonly device: string;
  /** base64url of nonce (24 bytes) followed by the XChaCha20-Poly1305 ciphertext. */
  readonly wrappedKey: string;
  readonly sig: string;
}

export interface SealEnvelopeInput {
  /** The canonical event bytes, from LLD-02. */
  readonly eventBytes: Uint8Array;
  /** The event ID, from LLD-02. `openEnvelope` recomputes it from the plaintext. */
  readonly eventId: string;
  readonly project: string;
  readonly epoch: number;
  /** Member ID of the author. */
  readonly author: string;
  /** The device's signing keys, or an invite's when joining. */
  readonly signer: SigningKeyPair;
  /** The project key of `epoch`. */
  readonly projectKey: Uint8Array;
}

export interface SealedEnvelope {
  readonly envelope: Envelope;
  readonly keyRecord: KeyRecord;
}

/** The random values one seal uses. Only tests pass these in, to get fixed bytes. */
export interface SealRandomness {
  readonly eventKey: Uint8Array;
  readonly nonce: Uint8Array;
  readonly keyNonce: Uint8Array;
}

/** Encrypts and signs one event with a fresh random event key and nonces. */
export async function sealEnvelope(input: SealEnvelopeInput): Promise<SealedEnvelope> {
  const sodium = await getSodium();
  const randomness = {
    eventKey: sodium.randombytes_buf(SYMMETRIC_KEY_BYTES),
    nonce: sodium.randombytes_buf(AEAD_NONCE_BYTES),
    keyNonce: sodium.randombytes_buf(AEAD_NONCE_BYTES),
  };
  try {
    return await sealEnvelopeWith(input, randomness);
  } finally {
    sodium.memzero(randomness.eventKey);
  }
}

/**
 * `sealEnvelope` with caller-chosen randomness. Not exported from the package:
 * it exists so known-answer tests can fix every byte. Reusing a nonce or event
 * key breaks confidentiality, so production code must call `sealEnvelope`.
 */
export async function sealEnvelopeWith(
  input: SealEnvelopeInput,
  randomness: SealRandomness,
): Promise<SealedEnvelope> {
  const sodium = await getSodium();
  checkEventId(input.eventId);
  checkProjectId(input.project);
  checkMemberId(input.author);
  checkEpoch(input.epoch);
  checkLength(input.projectKey, SYMMETRIC_KEY_BYTES, "project key");
  checkLength(randomness.eventKey, SYMMETRIC_KEY_BYTES, "event key");
  checkLength(randomness.nonce, AEAD_NONCE_BYTES, "nonce");
  checkLength(randomness.keyNonce, AEAD_NONCE_BYTES, "key nonce");
  checkSigningKeyLengths(input.signer);
  if (input.eventBytes.length > MAX_EVENT_BYTES) {
    throw new CryptoFormatError(`event is larger than ${MAX_EVENT_BYTES} bytes`);
  }
  // Every peer refuses to open JSON deeper than this, so never seal it.
  let eventText: string;
  try {
    eventText = fromUtf8(input.eventBytes);
  } catch {
    throw new CryptoFormatError("event is not UTF-8");
  }
  if (jsonDepth(eventText) > MAX_JSON_DEPTH) {
    throw new CryptoFormatError(`event nests deeper than ${MAX_JSON_DEPTH} levels`);
  }
  const keyId = await projectKeyId(input.project, input.epoch, input.projectKey);
  const device = await deviceIdOf(input.signer.publicKey);
  const context = { project: input.project, epoch: input.epoch, keyId, eventId: input.eventId };

  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    input.eventBytes,
    eventAssociatedData(context),
    null,
    randomness.nonce,
    randomness.eventKey,
  );
  const header: EnvelopeHeader = {
    v: ENVELOPE_VERSION,
    ...context,
    author: input.author,
    device,
    nonce: await toBase64Url(randomness.nonce),
    ciphertext: await toBase64Url(ciphertext),
  };
  const sig = sodium.crypto_sign_detached(
    await envelopeDigest(header, randomness.nonce, ciphertext),
    input.signer.secretKey,
  );

  const wrapKey = await projectSubkey(input.projectKey, "eventKeyWrap");
  let wrapped: Uint8Array;
  try {
    wrapped = concatBytes([
      randomness.keyNonce,
      sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        randomness.eventKey,
        keyRecordAssociatedData(context),
        null,
        randomness.keyNonce,
        wrapKey,
      ),
    ]);
  } finally {
    wipeSubkey(wrapKey);
  }
  const recordSig = sodium.crypto_sign_detached(
    await keyRecordDigest(input.project, input.epoch, keyId, input.eventId, device, wrapped),
    input.signer.secretKey,
  );
  return {
    envelope: { ...header, sig: await toBase64Url(sig) },
    keyRecord: {
      v: KEY_RECORD_VERSION,
      eventId: input.eventId,
      epoch: input.epoch,
      keyId,
      device,
      wrappedKey: await toBase64Url(wrapped),
      sig: await toBase64Url(recordSig),
    },
  };
}

/**
 * Checks the envelope's shape and its signature against its `device` key.
 * Needs no secret, so a relay holding the manifest can run it. Returns false
 * on any malformed field rather than throwing.
 */
export async function verifyEnvelopeSignature(value: unknown): Promise<boolean> {
  try {
    return await signatureVerifies(await decodeEnvelope(value));
  } catch {
    return false;
  }
}

/**
 * Checks a key record's shape and its signature against its own `device`
 * key, for `project`. A store or relay runs this before keeping a record. It
 * does not check that the device may write for the event: `openEnvelope`
 * compares it with the envelope's device.
 */
export async function verifyKeyRecord(value: unknown, project: string): Promise<boolean> {
  try {
    return await keyRecordSignatureVerifies(await decodeKeyRecord(value), project);
  } catch {
    return false;
  }
}

/** Which kind of key signed an envelope. */
export type SignerKind = "device" | "invite";

export interface OpenEnvelopeInput {
  readonly envelope: unknown;
  readonly keyRecord: unknown;
  /** The project the caller expects. An envelope for another project is rejected. */
  readonly project: string;
  /**
   * Returns the project key with this key ID in this epoch, or undefined if
   * this device never had it. Its key ID is checked again before use.
   */
  readonly projectKeyFor: (epoch: number, keyId: string) => Uint8Array | undefined;
  /**
   * Whether `device` may sign for `author` in `epoch`: "device" for one of the
   * author's devices that was not removed before `epoch`, "invite" for an
   * open invite key, or false. `DeviceRegistry.authorize` implements this.
   */
  readonly isAuthorDevice: (
    author: string,
    device: string,
    epoch: number,
  ) => SignerKind | false | Promise<SignerKind | false>;
  /** Whether the decrypted event is a `MemberAdded`, the only kind an invite key may sign. */
  /**
   * Whether the decrypted event is a `MemberAdded` that adds `author` itself:
   * the only event an invite key may sign. The caller must check that the
   * event's member is `author`, so the invite cannot add or speak for anyone
   * else. Called only for invite-signed envelopes.
   */
  readonly isMemberAdded: (
    eventBytes: Uint8Array,
    signer: { readonly author: string; readonly device: string; readonly epoch: number },
  ) => boolean | Promise<boolean>;
  /**
   * Recomputes the event ID from the canonical event bytes. Supplied by
   * LLD-02. It must be a collision-resistant hash of all of `eventBytes`:
   * XChaCha20-Poly1305 does not commit to its key, so this check is what stops
   * an author from making one ciphertext that opens to two events.
   */
  readonly eventIdOf: (eventBytes: Uint8Array) => string | Promise<string>;
  /**
   * Whether the event was retracted. A retracted event is never opened.
   * Required, so no caller forgets the tombstones: without it, a re-synced
   * key record opens a retracted event again. A caller with no retraction
   * state passes `() => false` on purpose.
   */
  readonly isRetracted: (eventId: string) => boolean | Promise<boolean>;
}

export interface OpenedEnvelope {
  readonly eventBytes: Uint8Array;
  readonly eventId: string;
  readonly author: string;
  readonly device: string;
  readonly epoch: number;
  readonly keyId: string;
  readonly via: SignerKind;
}

/**
 * Verifies, decrypts, and checks one envelope. Throws `CryptoVerifyError` if
 * the event was retracted, the signature fails, the device may not sign for
 * the author in this epoch, the key record does not match or is not signed by
 * the same device, decryption fails, the event ID does not match the
 * plaintext, or an invite key signed anything but `MemberAdded`. Throws
 * `CryptoFormatError` on a malformed input.
 */
export async function openEnvelope(input: OpenEnvelopeInput): Promise<OpenedEnvelope> {
  const sodium = await getSodium();
  const decoded = await decodeEnvelope(input.envelope);
  const { envelope } = decoded;
  if (envelope.project !== input.project) {
    throw new CryptoVerifyError("envelope is for another project");
  }
  if (await input.isRetracted(envelope.eventId)) {
    throw new CryptoVerifyError("event was retracted");
  }
  const record = await decodeKeyRecord(input.keyRecord);
  if (!(await signatureVerifies(decoded))) {
    throw new CryptoVerifyError("envelope signature does not verify");
  }
  const via = await input.isAuthorDevice(envelope.author, envelope.device, envelope.epoch);
  if (via !== "device" && via !== "invite") {
    throw new CryptoVerifyError("envelope device may not sign for its author in this epoch");
  }
  const { keyRecord } = record;
  if (
    keyRecord.eventId !== envelope.eventId ||
    keyRecord.epoch !== envelope.epoch ||
    keyRecord.keyId !== envelope.keyId ||
    keyRecord.device !== envelope.device
  ) {
    throw new CryptoVerifyError("key record does not match the envelope");
  }
  if (!(await keyRecordSignatureVerifies(record, envelope.project))) {
    throw new CryptoVerifyError("key record signature does not verify");
  }
  const projectKey = input.projectKeyFor(envelope.epoch, envelope.keyId);
  if (projectKey === undefined) {
    throw new CryptoVerifyError("no project key for this epoch and key ID");
  }
  checkLength(projectKey, SYMMETRIC_KEY_BYTES, "project key");
  if ((await projectKeyId(envelope.project, envelope.epoch, projectKey)) !== envelope.keyId) {
    throw new CryptoVerifyError("project key does not have the envelope's key ID");
  }

  const wrapKey = await projectSubkey(projectKey, "eventKeyWrap");
  let eventKey: Uint8Array;
  try {
    eventKey = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      record.wrapped.subarray(AEAD_NONCE_BYTES),
      keyRecordAssociatedData(envelope),
      record.wrapped.subarray(0, AEAD_NONCE_BYTES),
      wrapKey,
    );
  } catch {
    throw new CryptoVerifyError("event key does not decrypt");
  } finally {
    wipeSubkey(wrapKey);
  }
  let eventBytes: Uint8Array;
  try {
    eventBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      decoded.ciphertext,
      eventAssociatedData(envelope),
      decoded.nonce,
      eventKey,
    );
  } catch {
    throw new CryptoVerifyError("event does not decrypt");
  } finally {
    sodium.memzero(eventKey);
  }

  if ((await input.eventIdOf(eventBytes)) !== envelope.eventId) {
    sodium.memzero(eventBytes);
    throw new CryptoVerifyError("event ID does not match the decrypted event");
  }
  const signer = { author: envelope.author, device: envelope.device, epoch: envelope.epoch };
  if (via === "invite" && !(await input.isMemberAdded(eventBytes, signer))) {
    sodium.memzero(eventBytes);
    throw new CryptoVerifyError("an invite key may sign only a MemberAdded for its author");
  }
  return {
    eventBytes,
    eventId: envelope.eventId,
    author: envelope.author,
    device: envelope.device,
    epoch: envelope.epoch,
    keyId: envelope.keyId,
    via,
  };
}

/**
 * BLAKE2b-256 of the envelope's canonical JSON, base64url, over the known
 * fields only, so an extra field picked up in storage never changes it.
 * Retraction deletes only the key record, so this hash never changes.
 */
export async function envelopeHash(value: unknown): Promise<string> {
  const { envelope } = await decodeEnvelope(value);
  return toBase64Url(await blake2b256(canonicalBytes(envelope)));
}

/** Checks the shape of an untrusted envelope and returns it with only the known fields. */
export async function parseEnvelope(value: unknown): Promise<Envelope> {
  return (await decodeEnvelope(value)).envelope;
}

/** Checks the shape of an untrusted key record and returns it with only the known fields. */
export async function parseKeyRecord(value: unknown): Promise<KeyRecord> {
  return (await decodeKeyRecord(value)).keyRecord;
}

/** An envelope with its binary fields decoded once. */
export interface DecodedEnvelope {
  readonly envelope: Envelope;
  readonly deviceKey: Uint8Array;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly sig: Uint8Array;
}

/** Parses an envelope and decodes each binary field once. Not exported from the package. */
export async function decodeEnvelope(value: unknown): Promise<DecodedEnvelope> {
  const record = asRecord(value, "envelope");
  if (record.v !== ENVELOPE_VERSION) {
    throw new CryptoFormatError("unsupported envelope version");
  }
  const envelope: Envelope = {
    v: ENVELOPE_VERSION,
    project: checkProjectId(record.project),
    epoch: checkEpoch(record.epoch),
    keyId: await checkBase64Url(record.keyId, "keyId", HASH_BYTES),
    eventId: checkEventId(record.eventId),
    author: checkMemberId(record.author),
    device: checkString(record.device, "device"),
    nonce: checkString(record.nonce, "nonce"),
    ciphertext: checkString(record.ciphertext, "ciphertext"),
    sig: checkString(record.sig, "sig"),
  };
  const ciphertext = await fromBase64Url(envelope.ciphertext, "ciphertext");
  if (ciphertext.length < AEAD_TAG_BYTES || ciphertext.length > MAX_EVENT_BYTES + AEAD_TAG_BYTES) {
    throw new CryptoFormatError("ciphertext has the wrong length");
  }
  return {
    envelope,
    deviceKey: await fromBase64Url(envelope.device, "device", SIGN_PUBLIC_KEY_BYTES),
    nonce: await fromBase64Url(envelope.nonce, "nonce", AEAD_NONCE_BYTES),
    ciphertext,
    sig: await fromBase64Url(envelope.sig, "sig", SIGNATURE_BYTES),
  };
}

interface DecodedKeyRecord {
  readonly keyRecord: KeyRecord;
  readonly deviceKey: Uint8Array;
  readonly wrapped: Uint8Array;
  readonly sig: Uint8Array;
}

async function decodeKeyRecord(value: unknown): Promise<DecodedKeyRecord> {
  const record = asRecord(value, "key record");
  if (record.v !== KEY_RECORD_VERSION) {
    throw new CryptoFormatError("unsupported key record version");
  }
  const keyRecord: KeyRecord = {
    v: KEY_RECORD_VERSION,
    eventId: checkEventId(record.eventId),
    epoch: checkEpoch(record.epoch),
    keyId: await checkBase64Url(record.keyId, "keyId", HASH_BYTES),
    device: checkString(record.device, "device"),
    wrappedKey: checkString(record.wrappedKey, "wrappedKey"),
    sig: checkString(record.sig, "sig"),
  };
  return {
    keyRecord,
    deviceKey: await fromBase64Url(keyRecord.device, "device", SIGN_PUBLIC_KEY_BYTES),
    wrapped: await fromBase64Url(keyRecord.wrappedKey, "wrappedKey", WRAPPED_KEY_BYTES),
    sig: await fromBase64Url(keyRecord.sig, "sig", SIGNATURE_BYTES),
  };
}

async function signatureVerifies(decoded: DecodedEnvelope): Promise<boolean> {
  const sodium = await getSodium();
  const digest = await envelopeDigest(decoded.envelope, decoded.nonce, decoded.ciphertext);
  return sodium.crypto_sign_verify_detached(decoded.sig, digest, decoded.deviceKey);
}

async function keyRecordSignatureVerifies(
  decoded: DecodedKeyRecord,
  project: string,
): Promise<boolean> {
  const sodium = await getSodium();
  const { keyRecord } = decoded;
  const digest = await keyRecordDigest(
    project,
    keyRecord.epoch,
    keyRecord.keyId,
    keyRecord.eventId,
    keyRecord.device,
    decoded.wrapped,
  );
  return sodium.crypto_sign_verify_detached(decoded.sig, digest, decoded.deviceKey);
}

type EnvelopeHeader = Omit<Envelope, "sig">;

interface EventContext {
  readonly project: string;
  readonly epoch: number;
  readonly keyId: string;
  readonly eventId: string;
}

/** BLAKE2b-256 over every envelope field except the signature. Not exported from the package. */
export function envelopeDigest(
  header: EnvelopeHeader,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  return blake2b256(
    encodeFields(ENVELOPE_SIG_TAG, [
      header.v,
      header.project,
      header.epoch,
      header.keyId,
      header.eventId,
      header.author,
      header.device,
      nonce,
      ciphertext,
    ]),
  );
}

/** BLAKE2b-256 over every key record field except the signature, plus the project. */
export function keyRecordDigest(
  project: string,
  epoch: number,
  keyId: string,
  eventId: string,
  device: string,
  wrapped: Uint8Array,
): Promise<Uint8Array> {
  return blake2b256(
    encodeFields(KEY_RECORD_SIG_TAG, [
      KEY_RECORD_VERSION,
      project,
      epoch,
      keyId,
      eventId,
      device,
      wrapped,
    ]),
  );
}

function eventAssociatedData(context: EventContext): Uint8Array {
  return encodeFields(EVENT_AD_TAG, [
    context.project,
    context.epoch,
    context.keyId,
    context.eventId,
  ]);
}

function keyRecordAssociatedData(context: EventContext): Uint8Array {
  return encodeFields(KEY_RECORD_AD_TAG, [
    context.project,
    context.epoch,
    context.keyId,
    context.eventId,
  ]);
}
