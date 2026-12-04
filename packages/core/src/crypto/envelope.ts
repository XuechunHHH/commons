// The encrypted, signed envelope that carries one event, and the key record
// that holds the event's key. They are stored apart: deleting the key record
// retracts the event without touching the envelope.

import {
  blake2b256,
  CryptoFormatError,
  CryptoVerifyError,
  concatBytes,
  encodeFields,
  fromBase64Url,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import {
  deviceIdOf,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  type SigningKeyPair,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import { getSodium } from "./sodium.js";
import {
  asRecord,
  checkBase64UrlId,
  checkEpoch,
  checkEventId,
  checkLength,
  checkString,
} from "./validate.js";

export const ENVELOPE_VERSION = 1;
/** XChaCha20-Poly1305 nonce length, in bytes. Random nonces this long never repeat in practice. */
export const AEAD_NONCE_BYTES = 24;
/** Poly1305 tag length, in bytes. */
export const AEAD_TAG_BYTES = 16;
/** The largest canonical event this module seals or opens, in bytes. */
export const MAX_EVENT_BYTES = 1024 * 1024;

/** Domain tags. Each use of a key or signature gets its own, so they never cross. */
const EVENT_AD_TAG = "commons/event-ad/v1";
const ENVELOPE_SIG_TAG = "commons/envelope-sig/v1";
const KEY_RECORD_AD_TAG = "commons/key-record/v1";

/**
 * One encrypted event. Binary fields are unpadded base64url.
 *
 * - `ciphertext` is XChaCha20-Poly1305 of the canonical event bytes under the
 *   event key, with associated data binding project, epoch, and event ID.
 * - `sig` is Ed25519, by `device`, over BLAKE2b-256 of every other field.
 */
export interface Envelope {
  readonly v: 1;
  readonly project: string;
  readonly epoch: number;
  readonly eventId: string;
  /** Member ID of the author. */
  readonly author: string;
  /** Signing public key of the device (or invite key) that signed the envelope. */
  readonly device: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly sig: string;
}

/** An event key, encrypted with the project key of its epoch. */
export interface KeyRecord {
  readonly eventId: string;
  readonly epoch: number;
  /** base64url of nonce (24 bytes) followed by the XChaCha20-Poly1305 ciphertext. */
  readonly wrappedKey: string;
}

export interface SealInput {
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

export interface Sealed {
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
export async function sealEnvelope(input: SealInput): Promise<Sealed> {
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
  input: SealInput,
  randomness: SealRandomness,
): Promise<Sealed> {
  const sodium = await getSodium();
  checkEventId(input.eventId);
  checkBase64UrlId(input.project, "project");
  checkBase64UrlId(input.author, "author");
  checkEpoch(input.epoch);
  checkLength(input.projectKey, SYMMETRIC_KEY_BYTES, "project key");
  checkLength(randomness.eventKey, SYMMETRIC_KEY_BYTES, "event key");
  checkLength(randomness.nonce, AEAD_NONCE_BYTES, "nonce");
  checkLength(randomness.keyNonce, AEAD_NONCE_BYTES, "key nonce");
  if (input.eventBytes.length > MAX_EVENT_BYTES) {
    throw new CryptoFormatError(`event is larger than ${MAX_EVENT_BYTES} bytes`);
  }

  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    input.eventBytes,
    eventAssociatedData(input.project, input.epoch, input.eventId),
    null,
    randomness.nonce,
    randomness.eventKey,
  );
  const device = await deviceIdOf(input.signer.publicKey);
  const header = {
    v: ENVELOPE_VERSION,
    project: input.project,
    epoch: input.epoch,
    eventId: input.eventId,
    author: input.author,
    device,
    nonce: await toBase64Url(randomness.nonce),
    ciphertext: await toBase64Url(ciphertext),
  } as const;
  const digest = await envelopeDigest(header, randomness.nonce, ciphertext);
  const sig = sodium.crypto_sign_detached(digest, input.signer.secretKey);

  const wrapped = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    randomness.eventKey,
    keyRecordAssociatedData(input.project, input.epoch, input.eventId),
    null,
    randomness.keyNonce,
    input.projectKey,
  );
  return {
    envelope: { ...header, sig: await toBase64Url(sig) },
    keyRecord: {
      eventId: input.eventId,
      epoch: input.epoch,
      wrappedKey: await toBase64Url(concatBytes([randomness.keyNonce, wrapped])),
    },
  };
}

/**
 * Checks the envelope's signature against its `device` key. Needs no secret,
 * so a relay holding the manifest can run it. Returns false on any malformed
 * field rather than throwing.
 */
export async function verifyEnvelopeSignature(envelope: Envelope): Promise<boolean> {
  const sodium = await getSodium();
  try {
    const publicKey = await fromBase64Url(envelope.device, "device", SIGN_PUBLIC_KEY_BYTES);
    const nonce = await fromBase64Url(envelope.nonce, "nonce", AEAD_NONCE_BYTES);
    const ciphertext = await fromBase64Url(envelope.ciphertext, "ciphertext");
    const sig = await fromBase64Url(envelope.sig, "sig", SIGNATURE_BYTES);
    const digest = await envelopeDigest(envelope, nonce, ciphertext);
    return sodium.crypto_sign_verify_detached(sig, digest, publicKey);
  } catch {
    return false;
  }
}

export interface OpenInput {
  readonly envelope: unknown;
  readonly keyRecord: unknown;
  /** The project the caller expects. An envelope for another project is rejected. */
  readonly project: string;
  /** Returns the project key of an epoch, or undefined if this device never had it. */
  readonly projectKeyForEpoch: (epoch: number) => Uint8Array | undefined;
  /**
   * Whether `device` may sign for `author`: one of the author's devices from
   * `DeviceAdded` events, or an open invite key for a `MemberAdded`.
   */
  readonly isAuthorDevice: (author: string, device: string) => boolean | Promise<boolean>;
  /** Recomputes the event ID from the canonical event bytes. Supplied by LLD-02. */
  readonly eventIdOf: (eventBytes: Uint8Array) => string | Promise<string>;
}

export interface Opened {
  readonly eventBytes: Uint8Array;
  readonly eventId: string;
  readonly author: string;
  readonly device: string;
  readonly epoch: number;
}

/**
 * Verifies, decrypts, and checks one envelope. Throws `CryptoVerifyError` if
 * the signature fails, the device does not belong to the author, the key
 * record does not match, decryption fails, or the event ID does not match the
 * plaintext. Throws `CryptoFormatError` on a malformed input.
 */
export async function openEnvelope(input: OpenInput): Promise<Opened> {
  const sodium = await getSodium();
  const envelope = await parseEnvelope(input.envelope);
  const keyRecord = await parseKeyRecord(input.keyRecord);
  if (envelope.project !== input.project) {
    throw new CryptoVerifyError("envelope is for another project");
  }
  if (!(await verifyEnvelopeSignature(envelope))) {
    throw new CryptoVerifyError("envelope signature does not verify");
  }
  if (!(await input.isAuthorDevice(envelope.author, envelope.device))) {
    throw new CryptoVerifyError("envelope device does not belong to its author");
  }
  if (keyRecord.eventId !== envelope.eventId || keyRecord.epoch !== envelope.epoch) {
    throw new CryptoVerifyError("key record does not match the envelope");
  }
  const projectKey = input.projectKeyForEpoch(envelope.epoch);
  if (projectKey === undefined) {
    throw new CryptoVerifyError("no project key for this epoch");
  }
  checkLength(projectKey, SYMMETRIC_KEY_BYTES, "project key");

  const wrapped = await fromBase64Url(keyRecord.wrappedKey, "wrappedKey");
  if (wrapped.length !== AEAD_NONCE_BYTES + SYMMETRIC_KEY_BYTES + AEAD_TAG_BYTES) {
    throw new CryptoFormatError("wrappedKey has the wrong length");
  }
  let eventKey: Uint8Array;
  try {
    eventKey = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      wrapped.subarray(AEAD_NONCE_BYTES),
      keyRecordAssociatedData(envelope.project, envelope.epoch, envelope.eventId),
      wrapped.subarray(0, AEAD_NONCE_BYTES),
      projectKey,
    );
  } catch {
    throw new CryptoVerifyError("event key does not decrypt");
  }

  let eventBytes: Uint8Array;
  try {
    eventBytes = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      await fromBase64Url(envelope.ciphertext, "ciphertext"),
      eventAssociatedData(envelope.project, envelope.epoch, envelope.eventId),
      await fromBase64Url(envelope.nonce, "nonce", AEAD_NONCE_BYTES),
      eventKey,
    );
  } catch {
    throw new CryptoVerifyError("event does not decrypt");
  } finally {
    sodium.memzero(eventKey);
  }

  const recomputed = await input.eventIdOf(eventBytes);
  if (recomputed !== envelope.eventId) {
    sodium.memzero(eventBytes);
    throw new CryptoVerifyError("event ID does not match the decrypted event");
  }
  return {
    eventBytes,
    eventId: envelope.eventId,
    author: envelope.author,
    device: envelope.device,
    epoch: envelope.epoch,
  };
}

/**
 * BLAKE2b-256 of the envelope's canonical JSON, base64url. Snapshots and
 * sync use it. Retraction deletes only the key record, so this hash never
 * changes.
 */
export async function envelopeHash(envelope: Envelope): Promise<string> {
  return toBase64Url(await blake2b256(canonicalBytes(envelope)));
}

/** Checks the shape of an untrusted envelope and returns it with only the known fields. */
export async function parseEnvelope(value: unknown): Promise<Envelope> {
  const record = asRecord(value, "envelope");
  if (record.v !== ENVELOPE_VERSION) {
    throw new CryptoFormatError("unsupported envelope version");
  }
  const project = checkBase64UrlId(record.project, "project");
  const epoch = checkEpoch(record.epoch);
  const eventId = checkEventId(record.eventId);
  const author = checkBase64UrlId(record.author, "author");
  const device = checkString(record.device, "device");
  const nonce = checkString(record.nonce, "nonce");
  const ciphertext = checkString(record.ciphertext, "ciphertext");
  const sig = checkString(record.sig, "sig");
  await fromBase64Url(device, "device", SIGN_PUBLIC_KEY_BYTES);
  await fromBase64Url(nonce, "nonce", AEAD_NONCE_BYTES);
  await fromBase64Url(sig, "sig", SIGNATURE_BYTES);
  const ciphertextBytes = await fromBase64Url(ciphertext, "ciphertext");
  if (
    ciphertextBytes.length < AEAD_TAG_BYTES ||
    ciphertextBytes.length > MAX_EVENT_BYTES + AEAD_TAG_BYTES
  ) {
    throw new CryptoFormatError("ciphertext has the wrong length");
  }
  return {
    v: ENVELOPE_VERSION,
    project,
    epoch,
    eventId,
    author,
    device,
    nonce,
    ciphertext,
    sig,
  };
}

/** Checks the shape of an untrusted key record. */
export async function parseKeyRecord(value: unknown): Promise<KeyRecord> {
  const record = asRecord(value, "key record");
  const eventId = checkEventId(record.eventId);
  const epoch = checkEpoch(record.epoch);
  const wrappedKey = checkString(record.wrappedKey, "wrappedKey");
  await fromBase64Url(wrappedKey, "wrappedKey");
  return { eventId, epoch, wrappedKey };
}

type EnvelopeHeader = Omit<Envelope, "sig">;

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
      header.eventId,
      header.author,
      header.device,
      nonce,
      ciphertext,
    ]),
  );
}

function eventAssociatedData(project: string, epoch: number, eventId: string): Uint8Array {
  return encodeFields(EVENT_AD_TAG, [project, epoch, eventId]);
}

function keyRecordAssociatedData(project: string, epoch: number, eventId: string): Uint8Array {
  return encodeFields(KEY_RECORD_AD_TAG, [project, epoch, eventId]);
}
