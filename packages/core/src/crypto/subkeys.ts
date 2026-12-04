// One subkey per purpose, derived from each epoch's project key with
// crypto_kdf (BLAKE2b keyed by the project key, with a context and a subkey
// ID). The project key itself never encrypts anything, so a weakness or a
// misuse in one use (say, a nonce mistake in snapshot sealing) cannot touch
// another, and each use's ciphertexts are bound to that use by the key too.

import { SYMMETRIC_KEY_BYTES } from "./keys.js";
import { getSodium } from "./sodium.js";
import { checkLength } from "./validate.js";

/** `crypto_kdf` context for project-key subkeys: exactly 8 characters. */
const PROJECT_SUBKEY_CONTEXT = "cmProjKy";

/**
 * The purposes, with their `crypto_kdf` subkey IDs. An ID is never reused for
 * another purpose; a new purpose takes the next number.
 */
export const PROJECT_SUBKEY = {
  /** Wraps each event key in its key record (LLD-05). */
  eventKeyWrap: 1,
  /** Seals a snapshot manifest's hour and count (LLD-06). */
  snapshotFields: 2,
  /** Seals a snapshot's event ID list (LLD-06). */
  snapshotIdList: 3,
} as const;

export type ProjectSubkeyPurpose = keyof typeof PROJECT_SUBKEY;

/** The 32-byte subkey of `projectKey` for `purpose`. The caller wipes it after use. */
export async function projectSubkey(
  projectKey: Uint8Array,
  purpose: ProjectSubkeyPurpose,
): Promise<Uint8Array> {
  checkLength(projectKey, SYMMETRIC_KEY_BYTES, "project key");
  const sodium = await getSodium();
  return sodium.crypto_kdf_derive_from_key(
    SYMMETRIC_KEY_BYTES,
    PROJECT_SUBKEY[purpose],
    PROJECT_SUBKEY_CONTEXT,
    projectKey,
  );
}
