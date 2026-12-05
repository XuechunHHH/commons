// Proof that whoever names a device in a `MemberAdded` or `DeviceAdded`
// holds its signing key: the device signs its own two public keys, the
// project, and the member it joins. Device keys are public (manifests list
// them), so without this any member could claim another member's device.

import { blake2b256, encodeFields, fromBase64Url, toBase64Url } from "./bytes.js";
import {
  checkSigningKeyLengths,
  type DeviceKeys,
  deviceIdOf,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
} from "./keys.js";
import { getSodium } from "./sodium.js";

const DEVICE_PROOF_TAG = "commons/device-proof/v1";

/** A device's public keys as events carry them, with the device's own proof. */
export interface ProvenDeviceKeys {
  readonly sign: string;
  readonly box: string;
  /** Ed25519 by `sign` over BLAKE2b-256 of the tag, project, member, sign, and box. */
  readonly proof: string;
}

/** The `device` field for a `MemberAdded` or `DeviceAdded` of `member` in `project`. */
export async function proveDeviceKeys(
  project: string,
  member: string,
  keys: DeviceKeys,
): Promise<ProvenDeviceKeys> {
  checkSigningKeyLengths(keys.sign, "device");
  const sodium = await getSodium();
  const sign = await deviceIdOf(keys.sign.publicKey);
  const box = await toBase64Url(keys.box.publicKey);
  const digest = await proofDigest(project, member, sign, box);
  const proof = sodium.crypto_sign_detached(digest, keys.sign.secretKey);
  return { sign, box, proof: await toBase64Url(proof) };
}

/**
 * Whether `device.proof` is `device.sign`'s signature for this project and
 * member. Returns false on any malformed field. Needs no secret, so the
 * Projector and every peer check it the same way.
 */
export async function verifyDeviceProof(
  project: string,
  member: string,
  device: { readonly sign: string; readonly box: string; readonly proof?: string },
): Promise<boolean> {
  if (device.proof === undefined) {
    return false;
  }
  try {
    const sodium = await getSodium();
    const signKey = await fromBase64Url(device.sign, "device", SIGN_PUBLIC_KEY_BYTES);
    const proof = await fromBase64Url(device.proof, "proof", SIGNATURE_BYTES);
    const digest = await proofDigest(project, member, device.sign, device.box);
    return sodium.crypto_sign_verify_detached(proof, digest, signKey);
  } catch {
    return false;
  }
}

function proofDigest(project: string, member: string, sign: string, box: string) {
  return blake2b256(encodeFields(DEVICE_PROOF_TAG, [project, member, sign, box]));
}
