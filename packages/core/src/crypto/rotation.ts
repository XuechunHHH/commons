// Key rotation: a new random project key for the next epoch, sealed with
// crypto_box_seal to each remaining device's box key. A removed member's
// devices are left out, so they cannot read events of the new epoch.

import {
  CryptoFormatError,
  CryptoVerifyError,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
} from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { BOX_KEY_BYTES, SYMMETRIC_KEY_BYTES } from "./keys.js";
import { getSodium } from "./sodium.js";
import { asRecord, checkBase64UrlId, checkEpoch, checkLength } from "./validate.js";

const SEALED_KEY_VERSION = 1;

export interface RotationRecipient {
  /** The device ID (signing public key, base64url). */
  readonly device: string;
  readonly boxPublicKey: Uint8Array;
}

/** The new project key, sealed to one device. Goes into the `KeyRotated` event. */
export interface SealedProjectKey {
  readonly device: string;
  readonly sealed: string;
}

export interface Rotation {
  readonly epoch: number;
  readonly projectKey: Uint8Array;
  readonly sealedKeys: readonly SealedProjectKey[];
}

/**
 * Makes the project key for `epoch` and seals it to each recipient. The
 * sealed payload names the project, epoch, and device, so a box cannot be
 * replayed into another project, epoch, or device's slot. Pair it with a new
 * relay manifest that drops the removed devices.
 */
export async function rotateProjectKey(input: {
  readonly project: string;
  readonly epoch: number;
  readonly recipients: readonly RotationRecipient[];
}): Promise<Rotation> {
  const sodium = await getSodium();
  checkBase64UrlId(input.project, "project");
  checkEpoch(input.epoch);
  const devices = new Set<string>();
  for (const recipient of input.recipients) {
    checkLength(recipient.boxPublicKey, BOX_KEY_BYTES, "box public key");
    if (devices.has(recipient.device)) {
      throw new CryptoFormatError("a device is listed twice");
    }
    devices.add(recipient.device);
  }
  const projectKey = sodium.randombytes_buf(SYMMETRIC_KEY_BYTES);
  const projectKeyText = await toBase64Url(projectKey);
  const sealedKeys: SealedProjectKey[] = [];
  for (const recipient of input.recipients) {
    const payload = canonicalBytes({
      v: SEALED_KEY_VERSION,
      project: input.project,
      epoch: input.epoch,
      device: recipient.device,
      projectKey: projectKeyText,
    });
    const sealed = sodium.crypto_box_seal(payload, recipient.boxPublicKey);
    sodium.memzero(payload);
    sealedKeys.push({ device: recipient.device, sealed: await toBase64Url(sealed) });
  }
  return { epoch: input.epoch, projectKey, sealedKeys };
}

/**
 * Finds this device's sealed key and opens it. Throws `CryptoVerifyError` if
 * there is none (the device was removed) or it does not open or match.
 */
export async function openRotatedProjectKey(input: {
  readonly project: string;
  readonly epoch: number;
  readonly sealedKeys: readonly SealedProjectKey[];
  readonly device: string;
  readonly boxKeys: { readonly publicKey: Uint8Array; readonly secretKey: Uint8Array };
}): Promise<Uint8Array> {
  const sodium = await getSodium();
  const mine = input.sealedKeys.find((entry) => entry.device === input.device);
  if (mine === undefined) {
    throw new CryptoVerifyError("no key was sealed to this device");
  }
  let payload: Uint8Array;
  try {
    payload = sodium.crypto_box_seal_open(
      await fromBase64Url(mine.sealed, "sealed"),
      input.boxKeys.publicKey,
      input.boxKeys.secretKey,
    );
  } catch {
    throw new CryptoVerifyError("sealed project key does not open");
  }
  let record: Record<string, unknown>;
  try {
    record = asRecord(JSON.parse(fromUtf8(payload)), "sealed project key");
  } finally {
    sodium.memzero(payload);
  }
  if (
    record.v !== SEALED_KEY_VERSION ||
    record.project !== input.project ||
    record.epoch !== input.epoch ||
    record.device !== input.device
  ) {
    throw new CryptoVerifyError("sealed project key is for another project, epoch, or device");
  }
  return fromBase64Url(record.projectKey, "projectKey", SYMMETRIC_KEY_BYTES);
}
