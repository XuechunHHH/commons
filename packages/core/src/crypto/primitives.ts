// The libsodium primitives other core modules use, loaded once, with every
// function synchronous after the load, so a Merkle tree or a long list of
// seals costs no awaits. Snapshots (LLD-06) use these instead of loading
// libsodium themselves.

import {
  CryptoFormatError,
  CryptoVerifyError,
  concatBytes,
  type EncodedField,
  encodeFields,
  HASH_BYTES,
} from "./bytes.js";
import { AEAD_NONCE_BYTES, AEAD_TAG_BYTES } from "./envelope.js";
import {
  SIGN_PUBLIC_KEY_BYTES,
  SIGN_SECRET_KEY_BYTES,
  SIGNATURE_BYTES,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import { getSodium } from "./sodium.js";
import { isProjectSubkey, type ProjectSubkey, type ProjectSubkeyPurpose } from "./subkeys.js";

/** The sizes the primitives use, in bytes. */
export const CRYPTO_SIZES = {
  hash: HASH_BYTES,
  key: SYMMETRIC_KEY_BYTES,
  nonce: AEAD_NONCE_BYTES,
  tag: AEAD_TAG_BYTES,
  signature: SIGNATURE_BYTES,
  signPublicKey: SIGN_PUBLIC_KEY_BYTES,
  signSecretKey: SIGN_SECRET_KEY_BYTES,
} as const;

/** What a domain-tagged seal binds: a tag naming the use, and the fields it covers. */
export interface SealContext {
  readonly tag: string;
  readonly fields: readonly EncodedField[];
}

export interface CryptoPrimitives {
  /** BLAKE2b-256. */
  blake2b256(bytes: Uint8Array): Uint8Array;
  /**
   * XChaCha20-Poly1305 with a fresh random nonce, associated data encoded
   * from `context` (`encodeFields(tag, fields)`). Returns nonce || ciphertext.
   * `key` must be a subkey `projectSubkey` derived for `purpose`, never a
   * project key itself, a wiped subkey, or another purpose's subkey:
   * anything else throws `CryptoFormatError`.
   */
  seal<P extends ProjectSubkeyPurpose>(
    message: Uint8Array,
    context: SealContext,
    key: ProjectSubkey<P>,
    // NoInfer: P comes from the key alone, so a mismatched purpose fails to compile.
    purpose: NoInfer<P>,
  ): Uint8Array;
  /** Opens what `seal` returned. Throws `CryptoVerifyError` on any mismatch. */
  open<P extends ProjectSubkeyPurpose>(
    sealed: Uint8Array,
    context: SealContext,
    key: ProjectSubkey<P>,
    purpose: NoInfer<P>,
  ): Uint8Array;
  /**
   * Ed25519 over the BLAKE2b-256 digest of `encodeFields(tag, fields)`, so a
   * signature made for one use, named by its tag, never verifies for
   * another. Throws `CryptoFormatError` on a secret key of the wrong length.
   */
  signTagged(context: SealContext, secretKey: Uint8Array): Uint8Array;
  /** Whether `signature` is `publicKey`'s `signTagged` over `context`. False on bad lengths. */
  verifyTagged(signature: Uint8Array, context: SealContext, publicKey: Uint8Array): boolean;
  toBase64Url(bytes: Uint8Array): string;
  /** Throws `CryptoFormatError` on anything that is not unpadded base64url. */
  fromBase64Url(text: string): Uint8Array;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

let loaded: Promise<CryptoPrimitives> | undefined;

/** Loads libsodium once and returns the primitives. */
export function cryptoPrimitives(): Promise<CryptoPrimitives> {
  loaded ??= getSodium().then((sodium) => {
    const variant = sodium.base64_variants.URLSAFE_NO_PADDING;
    const checkKey = (key: Uint8Array, purpose: ProjectSubkeyPurpose) => {
      if (!(key instanceof Uint8Array) || key.length !== SYMMETRIC_KEY_BYTES) {
        throw new CryptoFormatError(`a key is ${SYMMETRIC_KEY_BYTES} bytes`);
      }
      if (!isProjectSubkey(key, purpose)) {
        throw new CryptoFormatError(
          `seal and open take a live ${purpose} subkey from projectSubkey, not a project key`,
        );
      }
    };
    const digest = (context: SealContext) =>
      sodium.crypto_generichash(HASH_BYTES, encodeFields(context.tag, context.fields), null);
    const associatedData = (context: SealContext) => encodeFields(context.tag, context.fields);
    return {
      blake2b256: (bytes) => sodium.crypto_generichash(HASH_BYTES, bytes, null),
      seal(message, context, key, purpose) {
        checkKey(key, purpose);
        const nonce = sodium.randombytes_buf(AEAD_NONCE_BYTES);
        const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
          message,
          associatedData(context),
          null,
          nonce,
          key,
        );
        return concatBytes([nonce, ciphertext]);
      },
      open(sealed, context, key, purpose) {
        checkKey(key, purpose);
        if (sealed.length < AEAD_NONCE_BYTES + AEAD_TAG_BYTES) {
          throw new CryptoVerifyError("sealed bytes are too short");
        }
        try {
          return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
            null,
            sealed.subarray(AEAD_NONCE_BYTES),
            associatedData(context),
            sealed.subarray(0, AEAD_NONCE_BYTES),
            key,
          );
        } catch {
          throw new CryptoVerifyError("sealed bytes do not open");
        }
      },
      signTagged(context, secretKey) {
        if (!(secretKey instanceof Uint8Array) || secretKey.length !== SIGN_SECRET_KEY_BYTES) {
          throw new CryptoFormatError(`a signing secret key is ${SIGN_SECRET_KEY_BYTES} bytes`);
        }
        return sodium.crypto_sign_detached(digest(context), secretKey);
      },
      verifyTagged(signature, context, publicKey) {
        if (
          !(signature instanceof Uint8Array) ||
          !(publicKey instanceof Uint8Array) ||
          signature.length !== SIGNATURE_BYTES ||
          publicKey.length !== SIGN_PUBLIC_KEY_BYTES
        ) {
          return false;
        }
        try {
          return sodium.crypto_sign_verify_detached(signature, digest(context), publicKey);
        } catch {
          return false;
        }
      },
      toBase64Url: (bytes) => sodium.to_base64(bytes, variant),
      fromBase64Url(text) {
        if (!BASE64URL_PATTERN.test(text)) {
          throw new CryptoFormatError("not base64url");
        }
        try {
          return sodium.from_base64(text, variant);
        } catch {
          throw new CryptoFormatError("not base64url");
        }
      },
    } satisfies CryptoPrimitives;
  });
  return loaded;
}
