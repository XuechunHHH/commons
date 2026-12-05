// Device keys, member and device IDs, project keys, and key IDs. A project
// ID is not random: it is derived from the project's first manifest (see
// manifest.ts), so no one can claim another team's ID on a relay.

import {
  blake2b256,
  CryptoFormatError,
  fromBase64Url,
  hashFieldsToId,
  toBase64Url,
} from "./bytes.js";
import { getSodium } from "./sodium.js";
import { asRecord, checkEpoch, checkLength, checkProjectId } from "./validate.js";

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

/** Format version of exported device keys. */
const DEVICE_KEYS_VERSION = 1;
const KEY_ID_TAG = "commons/key-id/v1";

/** A signing key pair: a device's, or an invite's. */
export interface SigningKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface BoxKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

/** The keys one device holds. The box key is separate from the signing key. */
export interface DeviceKeys {
  readonly sign: SigningKeyPair;
  readonly box: BoxKeyPair;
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
 * real devices use `generateDeviceKeys`. Not exported from the package.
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
/**
 * Checks a signing key pair's lengths before it signs, so a wrong key is a
 * `CryptoFormatError`, as every signing function promises, not an error from
 * libsodium.
 */
export function checkSigningKeyLengths(signer: SigningKeyPair, what = "signer"): void {
  checkLength(signer.publicKey, SIGN_PUBLIC_KEY_BYTES, `${what}'s public key`);
  checkLength(signer.secretKey, SIGN_SECRET_KEY_BYTES, `${what}'s secret key`);
}

export async function deviceIdOf(signPublicKey: Uint8Array): Promise<string> {
  checkLength(signPublicKey, SIGN_PUBLIC_KEY_BYTES, "signing public key");
  return toBase64Url(signPublicKey);
}

/** A member ID is BLAKE2b-256 of the member's first device signing public key, base64url. */
export async function memberIdOf(firstDeviceSignPublicKey: Uint8Array): Promise<string> {
  checkLength(firstDeviceSignPublicKey, SIGN_PUBLIC_KEY_BYTES, "signing public key");
  return toBase64Url(await blake2b256(firstDeviceSignPublicKey));
}

/** A new random project key for one epoch. */
export async function generateProjectKey(): Promise<Uint8Array> {
  const sodium = await getSodium();
  return sodium.randombytes_buf(SYMMETRIC_KEY_BYTES);
}

/**
 * The key ID of a project key: BLAKE2b-256 over a domain tag, the project,
 * the epoch, and the key, base64url. Envelopes and key records name it, so
 * two admins who rotate to the same epoch at once make two keys that never
 * collide, and a reader picks the right one.
 */
export async function projectKeyId(
  project: string,
  epoch: number,
  projectKey: Uint8Array,
): Promise<string> {
  checkProjectId(project);
  checkEpoch(epoch);
  checkLength(projectKey, SYMMETRIC_KEY_BYTES, "project key");
  return hashFieldsToId(KEY_ID_TAG, [project, epoch, projectKey]);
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
 * Rebuilds an Ed25519 key pair from the seed inside a 64-byte secret key and
 * checks both halves. The secret key is seed || public key, and libsodium
 * does not check that the copy of the public key matches the seed.
 */
export async function checkSigningKeyPair(
  publicKey: Uint8Array,
  secretKey: Uint8Array,
): Promise<void> {
  const sodium = await getSodium();
  checkLength(publicKey, SIGN_PUBLIC_KEY_BYTES, "signing public key");
  checkLength(secretKey, SIGN_SECRET_KEY_BYTES, "signing secret key");
  const rebuilt = sodium.crypto_sign_seed_keypair(sodium.crypto_sign_ed25519_sk_to_seed(secretKey));
  const matches =
    sodium.memcmp(rebuilt.privateKey, secretKey) && sodium.memcmp(rebuilt.publicKey, publicKey);
  sodium.memzero(rebuilt.privateKey);
  if (!matches) {
    throw new CryptoFormatError("signing public key does not match its secret key");
  }
}

/**
 * Reads exported device keys and checks that each public key belongs to its
 * secret key, so a corrupted or mixed-up store fails here instead of
 * producing signatures nobody can verify.
 */
export async function importDeviceKeys(value: unknown): Promise<DeviceKeys> {
  const record = asRecord(value, "device keys");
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
  await checkSigningKeyPair(signPublicKey, signSecretKey);
  if (!sodium.memcmp(sodium.crypto_scalarmult_base(boxSecretKey), boxPublicKey)) {
    throw new CryptoFormatError("box public key does not match its secret key");
  }
  return {
    sign: { publicKey: signPublicKey, secretKey: signSecretKey },
    box: { publicKey: boxPublicKey, secretKey: boxSecretKey },
  };
}
