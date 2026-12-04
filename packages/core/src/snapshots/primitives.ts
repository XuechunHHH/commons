// The libsodium primitives snapshots use: BLAKE2b-256, and XChaCha20-Poly1305
// for the sealed part of a manifest.
//
// The crypto folder (LLD-05) loads libsodium the same way but does not export
// these primitives, so this module loads `libsodium-wrappers-sumo` itself.
// Once crypto exports a sodium loader, BLAKE2b, and a domain-tagged AEAD,
// this file should use them instead.

import sodium from "libsodium-wrappers-sumo";

/** The names of the hash functions a manifest may name. Only BLAKE2b-256 today. */
export const HASH_NAMES = ["blake2b-256"] as const;

/** A hash function's name, as stored in each manifest. */
export type HashName = (typeof HASH_NAMES)[number];

/** The length of every digest, in bytes. */
export const DIGEST_LENGTH = 32;

/** The XChaCha20-Poly1305 nonce length, in bytes. */
export const SEAL_NONCE_BYTES = 24;

/** The project key length, in bytes. */
export const PROJECT_KEY_BYTES = 32;

/** A loaded hash function. `digest` is synchronous, so a Merkle tree costs no awaits. */
export type HashFunction = {
  readonly name: HashName;
  digest(bytes: Uint8Array): Uint8Array;
};

/** Loaded libsodium, for the functions below. */
export type SnapshotCrypto = {
  readonly hash: HashFunction;
  /** Encrypts `message` with `key`, bound to `associatedData`. Returns nonce then ciphertext. */
  seal(message: Uint8Array, associatedData: Uint8Array, key: Uint8Array): Uint8Array;
  /** Opens what `seal` returned. Throws if the key, data, or bytes do not match. */
  open(sealed: Uint8Array, associatedData: Uint8Array, key: Uint8Array): Uint8Array;
  toBase64Url(bytes: Uint8Array): string;
  /** Throws on anything that is not unpadded base64url. */
  fromBase64Url(text: string): Uint8Array;
};

let loaded: Promise<SnapshotCrypto> | undefined;

/** Loads libsodium once and returns the snapshot primitives. */
export function snapshotCrypto(): Promise<SnapshotCrypto> {
  loaded ??= sodium.ready.then(() => {
    const variant = sodium.base64_variants.URLSAFE_NO_PADDING;
    const checkKey = (key: Uint8Array) => {
      if (key.length !== PROJECT_KEY_BYTES) {
        throw new RangeError(`a project key is ${PROJECT_KEY_BYTES} bytes`);
      }
    };
    return {
      hash: {
        name: "blake2b-256",
        digest: (bytes: Uint8Array) => sodium.crypto_generichash(DIGEST_LENGTH, bytes, null),
      },
      seal(message, associatedData, key) {
        checkKey(key);
        const nonce = sodium.randombytes_buf(SEAL_NONCE_BYTES);
        const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
          message,
          associatedData,
          null,
          nonce,
          key,
        );
        const out = new Uint8Array(nonce.length + ciphertext.length);
        out.set(nonce);
        out.set(ciphertext, nonce.length);
        return out;
      },
      open(sealed, associatedData, key) {
        checkKey(key);
        if (sealed.length < SEAL_NONCE_BYTES) {
          throw new RangeError("sealed bytes are too short");
        }
        return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
          null,
          sealed.subarray(SEAL_NONCE_BYTES),
          associatedData,
          sealed.subarray(0, SEAL_NONCE_BYTES),
          key,
        );
      },
      toBase64Url: (bytes) => sodium.to_base64(bytes, variant),
      fromBase64Url(text) {
        if (!/^[A-Za-z0-9_-]*$/.test(text)) {
          throw new TypeError("not base64url");
        }
        return sodium.from_base64(text, variant);
      },
    } satisfies SnapshotCrypto;
  });
  return loaded;
}
