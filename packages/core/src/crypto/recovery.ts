// The recovery code for a solo project. Shown once at creation, it encrypts
// the device keys and project keys with a key derived through crypto_pwhash
// (Argon2id). With the code and the recovery kit, a new device restores keys
// that decrypt the project. The kit holds the project keys it was sealed
// with, so seal a new kit after each rotation.

import {
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  parseDecryptedJson,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { AEAD_NONCE_BYTES } from "./envelope.js";
import {
  type DeviceKeys,
  exportDeviceKeys,
  importDeviceKeys,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import { getSodium, type Sodium } from "./sodium.js";
import { asRecord, checkEpoch, checkLength, checkProjectId, MAX_LIST_LENGTH } from "./validate.js";

/** 20 random bytes: 160 bits, written as 32 base32 characters. */
export const RECOVERY_CODE_BYTES = 20;
/** Base32 characters in a code: 5 bits each. */
const RECOVERY_CODE_CHARS = (RECOVERY_CODE_BYTES * 8) / 5;
export const RECOVERY_KIT_VERSION = 1;
/** Characters per group in the written code, as in `ABCD-EFGH-...`. */
const RECOVERY_CODE_GROUP = 4;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_AD_TAG = "commons/recovery-kit/v1";
/** The only key derivation a kit may name. */
export const RECOVERY_KDF = "argon2id13";

/** A project key the kit restores. */
export interface RecoveredProjectKey {
  readonly project: string;
  readonly epoch: number;
  readonly key: Uint8Array;
}

/** What is stored next to the project. Safe to keep anywhere: only the code opens it. */
export interface RecoveryKit {
  readonly v: 1;
  readonly alg: typeof RECOVERY_KDF;
  readonly opslimit: number;
  readonly memlimit: number;
  readonly salt: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

export interface SealRecoveryKitInput {
  readonly code: string;
  readonly device: DeviceKeys;
  readonly projectKeys: readonly RecoveredProjectKey[];
}

export interface OpenRecoveryKitInput {
  readonly code: string;
  readonly kit: unknown;
}

export interface RecoveredKeys {
  readonly device: DeviceKeys;
  readonly projectKeys: RecoveredProjectKey[];
}

export interface RecoveryLimits {
  readonly opslimit: number;
  readonly memlimit: number;
}

/** A new recovery code, such as `ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567`. */
export async function createRecoveryCode(): Promise<string> {
  const sodium = await getSodium();
  const bytes = sodium.randombytes_buf(RECOVERY_CODE_BYTES);
  const text = base32Encode(bytes);
  sodium.memzero(bytes);
  const groups: string[] = [];
  for (let i = 0; i < text.length; i += RECOVERY_CODE_GROUP) {
    groups.push(text.slice(i, i + RECOVERY_CODE_GROUP));
  }
  return groups.join("-");
}

/**
 * Reads a recovery code as typed: case, spaces, and dashes don't matter.
 * Throws `CryptoFormatError` on any other character or the wrong length.
 */
export function parseRecoveryCode(code: string): Uint8Array {
  const text = code.toUpperCase().replace(/[\s-]/g, "");
  if (text.length !== RECOVERY_CODE_CHARS) {
    throw new CryptoFormatError("recovery code has the wrong length");
  }
  return base32Decode(text);
}

/** Argon2id cost for new kits: libsodium's interactive limits (2 passes, 64 MiB). */
export async function defaultRecoveryLimits(): Promise<RecoveryLimits> {
  const sodium = await getSodium();
  return {
    opslimit: sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
    memlimit: sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE,
  };
}

export async function sealRecoveryKit(input: SealRecoveryKitInput): Promise<RecoveryKit> {
  const sodium = await getSodium();
  const limits = await defaultRecoveryLimits();
  const salt = sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
  const nonce = sodium.randombytes_buf(AEAD_NONCE_BYTES);
  return sealRecoveryKitWith(input, { salt, nonce, ...limits });
}

/**
 * `sealRecoveryKit` with a fixed salt, nonce, and cost. Not exported from the
 * package: known-answer tests use it to fix every byte.
 */
export async function sealRecoveryKitWith(
  input: SealRecoveryKitInput,
  params: RecoveryLimits & { readonly salt: Uint8Array; readonly nonce: Uint8Array },
): Promise<RecoveryKit> {
  const sodium = await getSodium();
  assertLimits(sodium, params);
  checkLength(params.salt, sodium.crypto_pwhash_SALTBYTES, "salt");
  checkLength(params.nonce, AEAD_NONCE_BYTES, "nonce");
  // Parse the code first, so a typo throws before any secret is in memory.
  const codeBytes = parseRecoveryCode(input.code);
  if (input.projectKeys.length > MAX_LIST_LENGTH) {
    throw new CryptoFormatError(`a kit holds at most ${MAX_LIST_LENGTH} project keys`);
  }
  const projectKeys = [];
  for (const entry of input.projectKeys) {
    checkProjectId(entry.project);
    checkEpoch(entry.epoch);
    checkLength(entry.key, SYMMETRIC_KEY_BYTES, "project key");
    projectKeys.push({
      project: entry.project,
      epoch: entry.epoch,
      key: await toBase64Url(entry.key),
    });
  }
  const key = await deriveRecoveryKey(codeBytes, params.salt, params);
  sodium.memzero(codeBytes);
  const plaintext = canonicalBytes({
    device: await exportDeviceKeys(input.device),
    projectKeys,
  });
  try {
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      plaintext,
      recoveryAssociatedData(params, params.salt),
      null,
      params.nonce,
      key,
    );
    return {
      v: RECOVERY_KIT_VERSION,
      alg: RECOVERY_KDF,
      opslimit: params.opslimit,
      memlimit: params.memlimit,
      salt: await toBase64Url(params.salt),
      nonce: await toBase64Url(params.nonce),
      ciphertext: await toBase64Url(ciphertext),
    };
  } finally {
    sodium.memzero(key);
    sodium.memzero(plaintext);
  }
}

/**
 * Opens a recovery kit with its code. Throws `CryptoVerifyError` on a wrong
 * code or a changed kit, and `CryptoFormatError` on a malformed kit or one
 * whose Argon2id cost is outside the accepted range.
 */
export async function openRecoveryKit(input: OpenRecoveryKitInput): Promise<RecoveredKeys> {
  const sodium = await getSodium();
  const kit = asRecord(input.kit, "recovery kit");
  if (kit.v !== RECOVERY_KIT_VERSION || kit.alg !== RECOVERY_KDF) {
    throw new CryptoFormatError("unsupported recovery kit version");
  }
  const limits = { opslimit: kit.opslimit, memlimit: kit.memlimit };
  assertLimits(sodium, limits);
  const salt = await fromBase64Url(kit.salt, "salt", sodium.crypto_pwhash_SALTBYTES);
  const nonce = await fromBase64Url(kit.nonce, "nonce", AEAD_NONCE_BYTES);
  const ciphertext = await fromBase64Url(kit.ciphertext, "ciphertext");
  const codeBytes = parseRecoveryCode(input.code);
  const key = await deriveRecoveryKey(codeBytes, salt, limits);
  sodium.memzero(codeBytes);
  let plaintext: Uint8Array;
  try {
    plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      ciphertext,
      recoveryAssociatedData(limits, salt),
      nonce,
      key,
    );
  } catch {
    throw new CryptoVerifyError("wrong recovery code, or the kit was changed");
  } finally {
    sodium.memzero(key);
  }
  let contents: Record<string, unknown>;
  try {
    contents = asRecord(parseDecryptedJson(plaintext, "recovery contents"), "recovery contents");
  } finally {
    sodium.memzero(plaintext);
  }
  const device = await importDeviceKeys(contents.device);
  if (!Array.isArray(contents.projectKeys) || contents.projectKeys.length > MAX_LIST_LENGTH) {
    throw new CryptoFormatError("projectKeys must be an array");
  }
  const projectKeys: RecoveredProjectKey[] = [];
  for (const item of contents.projectKeys) {
    const entry = asRecord(item, "project key");
    projectKeys.push({
      project: checkProjectId(entry.project),
      epoch: checkEpoch(entry.epoch),
      key: await fromBase64Url(entry.key, "key", SYMMETRIC_KEY_BYTES),
    });
  }
  return { device, projectKeys };
}

/**
 * Argon2id of the decoded code bytes, so formatting never changes the key.
 * Leaves `codeBytes` as it is; the caller wipes it.
 */
export async function deriveRecoveryKey(
  codeBytes: Uint8Array,
  salt: Uint8Array,
  limits: RecoveryLimits,
): Promise<Uint8Array> {
  const sodium = await getSodium();
  return sodium.crypto_pwhash(
    SYMMETRIC_KEY_BYTES,
    codeBytes,
    salt,
    limits.opslimit,
    limits.memlimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
}

/**
 * Accepts costs from libsodium's minimum up to its moderate limits, so a
 * planted kit cannot make a device spend gigabytes or hours on one attempt.
 */
function assertLimits(
  sodium: Sodium,
  limits: { readonly opslimit: unknown; readonly memlimit: unknown },
): asserts limits is RecoveryLimits {
  checkRange(
    limits.opslimit,
    sodium.crypto_pwhash_OPSLIMIT_MIN,
    sodium.crypto_pwhash_OPSLIMIT_MODERATE,
    "opslimit",
  );
  checkRange(
    limits.memlimit,
    sodium.crypto_pwhash_MEMLIMIT_MIN,
    sodium.crypto_pwhash_MEMLIMIT_MODERATE,
    "memlimit",
  );
}

function checkRange(value: unknown, min: number, max: number, field: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new CryptoFormatError(`recovery kit ${field} is out of range`);
  }
}

function recoveryAssociatedData(limits: RecoveryLimits, salt: Uint8Array): Uint8Array {
  return encodeFields(RECOVERY_AD_TAG, [RECOVERY_KDF, limits.opslimit, limits.memlimit, salt]);
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(text: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) {
      throw new CryptoFormatError("recovery code has a character outside A-Z and 2-7");
    }
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}
