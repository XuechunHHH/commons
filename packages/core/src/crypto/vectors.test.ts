// Known-answer vectors. Fixed keys, nonces, and salts must give these exact
// bytes. If a refactor changes any of them, the wire format changed: that
// needs a new format version, not a new vector.

import { describe, expect, it } from "vitest";
import { encodeFields, toBase64Url } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { testEventId } from "./crypto.test-support.js";
import { envelopeHash, openEnvelope, sealEnvelopeWith } from "./envelope.js";
import { inviteBundleId } from "./invite.js";
import { deviceIdOf, deviceKeysFromSeeds, memberIdOf } from "./keys.js";
import { createGenesisManifest, manifestHash, verifyManifest } from "./manifest.js";
import {
  defaultRecoveryLimits,
  deriveRecoveryKey,
  openRecoveryKit,
  parseRecoveryCode,
  sealRecoveryKitWith,
} from "./recovery.js";

/** A byte string of `length` copies of `byte`. */
function fill(length: number, byte: number): Uint8Array {
  return new Uint8Array(length).fill(byte);
}

const SIGN_SEED = fill(32, 1);
const BOX_SEED = fill(32, 2);
const PROJECT_ID_BYTES = fill(16, 3);
const PROJECT_KEY = fill(32, 4);
const EVENT_KEY = fill(32, 5);
const NONCE = fill(24, 6);
const KEY_NONCE = fill(24, 8);
const INVITE_SIGN_SEED = fill(32, 9);
const INVITE_BOX_SEED = fill(32, 10);
const RECOVERY_SALT = fill(16, 11);
const RECOVERY_NONCE = fill(24, 12);
const INVITE_SECRET = fill(32, 13);
const EPOCH = 7;
const EVENT_ID = "ev-kat-1";
const EVENT = { type: "FactAdded", text: "known answer" };
const INVITE_EXPIRES_AT = 1_800_000_000_000;
const RECOVERY_CODE = "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH";

// The Ed25519 public key for the all-0x01 seed matches other Ed25519
// implementations, so this vector also checks libsodium itself.
const SIGN_PUBLIC_KEY = "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w";
const BOX_PUBLIC_KEY = "YDRufJEaX2uhVBKRdMr-dbKUrDu9VUljL0jOxiZvhBA";
const MEMBER_ID = "xeIascn2Ai2Bw7JeNDbLfx33f5ZSrj4TEMKOYh3Ye0w";
const PROJECT = "AwMDAwMDAwMDAwMDAwMDAw";
const INVITE_KEY = "_RckOFqgx1tk-3jNYC-h2ZH96_drE8WO1wLqyDXp9hg";
const ENCODED_FIELDS = "AAAAAXQAAAACYWIAAAAIAAAAAAAAAAEAAAAC__8";
const ENVELOPE_HASH = "aX2Gho24lhvjwvGekXTViWpFhprGhptVVEkCMRizg_U";
const MANIFEST_HASH = "gFP7HOrkJAjnluPukq1xj77SPSnWfJmyR_UTFuI66xU";
const BUNDLE_ID = "OxDrNiGwN7-JOM3D1L1jDFFPVE2-ZuL2WUsGGJ6BKHg";
const RECOVERY_KEY = "kYTTaebES5nIjtVciQTx1RyAOzGnLWgfjKXNXxMeCz8";

const ENVELOPE = {
  v: 1,
  project: PROJECT,
  epoch: EPOCH,
  eventId: EVENT_ID,
  author: MEMBER_ID,
  device: SIGN_PUBLIC_KEY,
  nonce: "BgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYG",
  ciphertext: "u3MWV0kowV8mS0sq-jxlIvFery806mTQC6PDWFWawOqLpIYKaaz_xgIYVKypR5NpGQbT2BJutwoSGw",
  sig: "eOlXzy9rF3wIe5TtPW0Uzvm1R7TslpuSNJFpjgptPbNUdNYf2Ajfwn85ESMZ1lyXiOpopi7jTnb7WPGVDdAGBg",
} as const;

const KEY_RECORD = {
  eventId: EVENT_ID,
  epoch: EPOCH,
  wrappedKey:
    "CAgICAgICAgICAgICAgICAgICAgICAgI_nQoGM-CyURknJZ1ENvASngqY1u92oh9RtWDivy0UUK7h2a-G0-EwewJ7DsA_VOB",
} as const;

const MANIFEST = {
  v: 1,
  project: PROJECT,
  version: 1,
  prev: null,
  admins: [SIGN_PUBLIC_KEY],
  devices: [SIGN_PUBLIC_KEY],
  invites: [{ key: INVITE_KEY, expiresAt: INVITE_EXPIRES_AT, bundle: BUNDLE_ID }],
  signer: SIGN_PUBLIC_KEY,
  sig: "M_e0zBROHJh5lV-RWVgqur4zBHWXrL-h5RKl7fHP_CkvYRF5WrsAdZvubJV1GEWRht5DAxtf0fh4R7FXNQGoDA",
} as const;

const RECOVERY_KIT = {
  v: 1,
  alg: "argon2id13",
  opslimit: 2,
  memlimit: 67108864,
  salt: "CwsLCwsLCwsLCwsLCwsLCw",
  nonce: "DAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  ciphertext:
    "JslcpI4I5uOOTJCo5r6r41XvJCcJCryBNMphJRnhJkMjT2KlAzNwnQCjbfdJKOamL-CgNge2NLL1gx6V2dTepvdXioQECVBjwQCbfujV7QdnZVWQ8m1ZMsnyi4xjMCaYdcZzpawAkKNQmVodl-FnPzUFeaZt6t73Pfiv1s8nVr6zDQ_Jkn3H-4-dFCUq8GT_3uS-gp5n-VJLs0GzRmSUlNarcguNFls5B5rlQk7kBKXB9HO1kyA78R_Z1ewR5TJdD6B4ITf7ChLmMKHIddyYFodolD-RLFHjg6luuE40ddKzU_jyamjEzfBkCtGhRopNBE_VvA3g-gubabLUj4vcmO3D8BVTk-w8DuyPbYK528TZnPRoKBfskl5VwN8Wtmg1IsFq0klButs05y6HknRMpVPBPMA_1ByqT4AG6YFz21uuz-iQsjW3xAd4cfP_ME7egKMzYbkMF_lDhdFQSXvPUlGzbiTpFyJYMZoIJQ4ok_gOguzbQwKAmriOPjPR1TPAOwE3vzmu8so4N8sfOq4FEDJnngv_DKkZSfM1Aal83N0tI8aBZ_t2GBFo-jnY63FFwAmyKZ_b",
} as const;

function fixedKeys() {
  return deviceKeysFromSeeds(SIGN_SEED, BOX_SEED);
}

describe("known-answer vectors", () => {
  it("device keys, member ID, and device ID", async () => {
    const keys = await fixedKeys();
    expect(await toBase64Url(keys.sign.publicKey)).toBe(SIGN_PUBLIC_KEY);
    expect(await toBase64Url(keys.box.publicKey)).toBe(BOX_PUBLIC_KEY);
    expect(await memberIdOf(keys.sign.publicKey)).toBe(MEMBER_ID);
    expect(await deviceIdOf(keys.sign.publicKey)).toBe(SIGN_PUBLIC_KEY);
  });

  it("the length-prefixed field encoding", async () => {
    expect(await toBase64Url(encodeFields("t", ["ab", 1, fill(2, 255)]))).toBe(ENCODED_FIELDS);
  });

  it("the envelope, its key record, and its hash", async () => {
    const keys = await fixedKeys();
    const project = await toBase64Url(PROJECT_ID_BYTES);
    expect(project).toBe(PROJECT);
    const sealed = await sealEnvelopeWith(
      {
        eventBytes: canonicalBytes(EVENT),
        eventId: EVENT_ID,
        project,
        epoch: EPOCH,
        author: MEMBER_ID,
        signer: keys.sign,
        projectKey: PROJECT_KEY,
      },
      { eventKey: EVENT_KEY, nonce: NONCE, keyNonce: KEY_NONCE },
    );
    expect(sealed.envelope).toEqual(ENVELOPE);
    expect(sealed.keyRecord).toEqual(KEY_RECORD);
    expect(await envelopeHash(sealed.envelope)).toBe(ENVELOPE_HASH);
  });

  it("the fixed envelope still opens to the fixed event", async () => {
    const opened = await openEnvelope({
      envelope: ENVELOPE,
      keyRecord: KEY_RECORD,
      project: PROJECT,
      projectKeyForEpoch: (epoch) => (epoch === EPOCH ? PROJECT_KEY : undefined),
      isAuthorDevice: (author, device) => author === MEMBER_ID && device === SIGN_PUBLIC_KEY,
      eventIdOf: () => EVENT_ID,
    });
    expect(opened.eventBytes).toEqual(canonicalBytes(EVENT));
    await expect(
      openEnvelope({
        envelope: ENVELOPE,
        keyRecord: KEY_RECORD,
        project: PROJECT,
        projectKeyForEpoch: () => PROJECT_KEY,
        isAuthorDevice: () => true,
        eventIdOf: testEventId,
      }),
    ).rejects.toThrow("event ID does not match");
  });

  it("the relay manifest and its hash", async () => {
    const keys = await fixedKeys();
    const invite = await deviceKeysFromSeeds(INVITE_SIGN_SEED, INVITE_BOX_SEED);
    expect(await deviceIdOf(invite.sign.publicKey)).toBe(INVITE_KEY);
    const manifest = await createGenesisManifest(
      PROJECT,
      {
        admins: [SIGN_PUBLIC_KEY],
        devices: [SIGN_PUBLIC_KEY],
        invites: [{ key: INVITE_KEY, expiresAt: INVITE_EXPIRES_AT, bundle: BUNDLE_ID }],
      },
      keys.sign,
    );
    expect(manifest).toEqual(MANIFEST);
    expect(await manifestHash(manifest)).toBe(MANIFEST_HASH);
    await verifyManifest(MANIFEST, null);
  });

  it("the invite bundle ID", async () => {
    expect(await inviteBundleId(INVITE_SECRET)).toBe(BUNDLE_ID);
  });

  it("the recovery key and recovery kit", async () => {
    const limits = await defaultRecoveryLimits();
    expect(limits).toEqual({ opslimit: RECOVERY_KIT.opslimit, memlimit: RECOVERY_KIT.memlimit });
    const key = await deriveRecoveryKey(parseRecoveryCode(RECOVERY_CODE), RECOVERY_SALT, limits);
    expect(await toBase64Url(key)).toBe(RECOVERY_KEY);
    const keys = await fixedKeys();
    const kit = await sealRecoveryKitWith(
      {
        code: RECOVERY_CODE,
        device: keys,
        projectKeys: [{ project: PROJECT, epoch: EPOCH, key: PROJECT_KEY }],
      },
      { ...limits, salt: RECOVERY_SALT, nonce: RECOVERY_NONCE },
    );
    expect(kit).toEqual(RECOVERY_KIT);
    const recovered = await openRecoveryKit({ code: RECOVERY_CODE, kit: RECOVERY_KIT });
    expect(recovered.device).toEqual(keys);
    expect(recovered.projectKeys).toEqual([{ project: PROJECT, epoch: EPOCH, key: PROJECT_KEY }]);
  }, 30_000);
});
