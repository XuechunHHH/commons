// Device keys, member and device IDs, project keys, and project IDs.

import { blake2b256, CryptoFormatError, fromBase64Url, toBase64Url } from "./bytes.js";
import { getSodium } from "./sodium.js";

/** Ed25519 public key length, in bytes. */
export const SIGN_PUBLIC_KEY_BYTES = 32;
/** Ed25519 secret key length (seed and public key), in bytes. */
export const SIGN_SECRET_KEY_BYTES = 64;
/** Ed25519 signature length, in bytes. */
export const SIGNATURE_BYTES = 64;
/** X25519 key length, public or secret, in bytes. */
export const BOX_KEY_BYTES = 32;
/** Project keys and event keys are 32 random bytes. */
export const SYMMETRIC_KEY_BYTES = 32;
/** Project IDs are 16 random bytes, base64url. */
export const PROJECT_ID_BYTES = 16;

/** Format version of exported device keys. */
const DEVICE_KEYS_VERSION = 1;

/** A signing key pair: a device's, or an invite's. */
export interface SigningKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

/** The keys one device holds. The box key is separate from the signing key. */
export interface DeviceKeys {
  readonly sign: SigningKeyPair;
  readonly box: { readonly publicKey: Uint8Array; readonly secretKey: Uint8Array };
}

/** Device keys as JSON-safe text, for a key store. Every field is base64url. */
export interface ExportedDeviceKeys {
  readonly v: 1;
  readonly signPublicKey: string;
  readonly signSecretKey: string;
  readonly boxPublicKey: string;
  readonly boxSecretKey: string;
}

export async function generateDeviceKeys(): Promise<DeviceKeys> {
  const sodium = await getSodium();
  const sign = sodium.crypto_sign_keypair();
  const box = sodium.crypto_box_keypair();
  return {
    sign: { publicKey: sign.publicKey, secretKey: sign.privateKey },
    box: { publicKey: box.publicKey, secretKey: box.privateKey },
  };
}

/**
 * Builds device keys from two 32-byte seeds. For known-answer tests only:
 * real devices use `generateDeviceKeys`.
 */
export async function deviceKeysFromSeeds(
  signSeed: Uint8Array,
  boxSeed: Uint8Array,
): Promise<DeviceKeys> {
  const sodium = await getSodium();
  const sign = sodium.crypto_sign_seed_keypair(signSeed);
  const box = sodium.crypto_box_seed_keypair(boxSeed);
  return {
    sign: { publicKey: sign.publicKey, secretKey: sign.privateKey },
    box: { publicKey: box.publicKey, secretKey: box.privateKey },
  };
}

/** A device ID is its signing public key, base64url. */
export async function deviceIdOf(signPublicKey: Uint8Array): Promise<string> {
  if (signPublicKey.length !== SIGN_PUBLIC_KEY_BYTES) {
    throw new CryptoFormatError(`signing public key must be ${SIGN_PUBLIC_KEY_BYTES} bytes`);
  }
  return toBase64Url(signPublicKey);
}

/** A member ID is BLAKE2b-256 of the member's first device signing public key, base64url. */
export async function memberIdOf(firstDeviceSignPublicKey: Uint8Array): Promise<string> {
  if (firstDeviceSignPublicKey.length !== SIGN_PUBLIC_KEY_BYTES) {
    throw new CryptoFormatError(`signing public key must be ${SIGN_PUBLIC_KEY_BYTES} bytes`);
  }
  return toBase64Url(await blake2b256(firstDeviceSignPublicKey));
}

/** A new random project key for one epoch. */
export async function generateProjectKey(): Promise<Uint8Array> {
  const sodium = await getSodium();
  return sodium.randombytes_buf(SYMMETRIC_KEY_BYTES);
}

/** A new random project ID, base64url. The relay keys stored data by it. */
export async function generateProjectId(): Promise<string> {
  const sodium = await getSodium();
  return toBase64Url(sodium.randombytes_buf(PROJECT_ID_BYTES));
}

export async function exportDeviceKeys(keys: DeviceKeys): Promise<ExportedDeviceKeys> {
  return {
    v: DEVICE_KEYS_VERSION,
    signPublicKey: await toBase64Url(keys.sign.publicKey),
    signSecretKey: await toBase64Url(keys.sign.secretKey),
    boxPublicKey: await toBase64Url(keys.box.publicKey),
    boxSecretKey: await toBase64Url(keys.box.secretKey),
  };
}

/**
 * Reads exported device keys and checks that each public key belongs to its
 * secret key, so a corrupted or mixed-up store fails here instead of
 * producing signatures nobody can verify.
 */
export async function importDeviceKeys(value: unknown): Promise<DeviceKeys> {
  if (typeof value !== "object" || value === null) {
    throw new CryptoFormatError("device keys must be an object");
  }
  const record = value as Record<string, unknown>;
  if (record.v !== DEVICE_KEYS_VERSION) {
    throw new CryptoFormatError("unsupported device keys version");
  }
  const sodium = await getSodium();
  const signPublicKey = await fromBase64Url(
    record.signPublicKey,
    "signPublicKey",
    SIGN_PUBLIC_KEY_BYTES,
  );
  const signSecretKey = await fromBase64Url(
    record.signSecretKey,
    "signSecretKey",
    SIGN_SECRET_KEY_BYTES,
  );
  const boxPublicKey = await fromBase64Url(record.boxPublicKey, "boxPublicKey", BOX_KEY_BYTES);
  const boxSecretKey = await fromBase64Url(record.boxSecretKey, "boxSecretKey", BOX_KEY_BYTES);
  // An Ed25519 secret key is seed || public key, so rebuild the pair from the
  // seed rather than trusting the copy of the public key inside it.
  const derivedSign = sodium.crypto_sign_seed_keypair(
    sodium.crypto_sign_ed25519_sk_to_seed(signSecretKey),
  );
  const derivedBox = sodium.crypto_scalarmult_base(boxSecretKey);
  if (
    !sodium.memcmp(derivedSign.privateKey, signSecretKey) ||
    !sodium.memcmp(derivedSign.publicKey, signPublicKey) ||
    !sodium.memcmp(derivedBox, boxPublicKey)
  ) {
    throw new CryptoFormatError("device public keys do not match their secret keys");
  }
  return {
    sign: { publicKey: signPublicKey, secretKey: signSecretKey },
    box: { publicKey: boxPublicKey, secretKey: boxSecretKey },
  };
}
