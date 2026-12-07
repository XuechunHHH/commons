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

declare const SUBKEY_PURPOSE: unique symbol;

/**
 * A subkey `projectSubkey` derived for purpose `P`. The brand keeps a raw
 * project key, or another purpose's subkey, from being passed where a
 * subkey is due; `isProjectSubkey` checks the same at run time.
 */
export type ProjectSubkey<P extends ProjectSubkeyPurpose = ProjectSubkeyPurpose> = Uint8Array & {
  readonly [SUBKEY_PURPOSE]: P;
};

// Every subkey this module derived, and its purpose, so a seal can refuse
// bytes that did not come from `projectSubkey`.
const DERIVED = new WeakMap<Uint8Array, ProjectSubkeyPurpose>();

/** The 32-byte subkey of `projectKey` for `purpose`. The caller wipes it with `wipeSubkey`. */
export async function projectSubkey<P extends ProjectSubkeyPurpose>(
  projectKey: Uint8Array,
  purpose: P,
): Promise<ProjectSubkey<P>> {
  checkLength(projectKey, SYMMETRIC_KEY_BYTES, "project key");
  const sodium = await getSodium();
  const subkey = sodium.crypto_kdf_derive_from_key(
    SYMMETRIC_KEY_BYTES,
    PROJECT_SUBKEY[purpose],
    PROJECT_SUBKEY_CONTEXT,
    projectKey,
  );
  DERIVED.set(subkey, purpose);
  return subkey as ProjectSubkey<P>;
}

/**
 * Zeroes a subkey and forgets it, so a wiped key can never seal or open
 * again. Use it instead of `fill(0)`. A copy of a subkey (`slice`, a
 * structured clone) is never a subkey: derive again where it is needed.
 */
export function wipeSubkey(key: ProjectSubkey): void {
  key.fill(0);
  DERIVED.delete(key);
}

/** Whether `key` is a subkey `projectSubkey` derived, for `purpose` if given. */
export function isProjectSubkey(key: unknown, purpose?: ProjectSubkeyPurpose): boolean {
  if (!(key instanceof Uint8Array)) {
    return false;
  }
  const derived = DERIVED.get(key);
  return derived !== undefined && (purpose === undefined || derived === purpose);
}
