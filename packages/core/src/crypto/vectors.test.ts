// Known-answer vectors. Fixed keys, nonces, seeds, and salts must give these
// exact bytes. If a refactor changes any of them, the wire format changed:
// that needs a new format version, not a new vector.

import { describe, expect, it } from "vitest";
import { encodeFields, fromUtf8, toBase64Url } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { isTestMemberAdded, testEventId } from "./crypto.test-support.js";
import { envelopeHash, openEnvelope, sealEnvelopeWith } from "./envelope.js";
import { createInviteWith, inviteBundleId, openInviteBundle, parseInviteLink } from "./invite.js";
import { deviceIdOf, deviceKeysFromSeeds, memberIdOf, projectKeyId } from "./keys.js";
import { createProjectWith, manifestHash, verifyManifest } from "./manifest.js";
import {
  defaultRecoveryLimits,
  deriveRecoveryKey,
  openRecoveryKit,
  parseRecoveryCode,
  sealRecoveryKitWith,
} from "./recovery.js";
import { sealedKeyPayload } from "./rotation.js";
import { getSodium } from "./sodium.js";

/** A byte string of `length` copies of `byte`. */
function fill(length: number, byte: number): Uint8Array {
  return new Uint8Array(length).fill(byte);
}

const SIGN_SEED = fill(32, 1);
const BOX_SEED = fill(32, 2);
const PROJECT_SEED = fill(16, 3);
const PROJECT_KEY = fill(32, 4);
const EVENT_KEY = fill(32, 5);
const NONCE = fill(24, 6);
const KEY_NONCE = fill(24, 8);
const INVITE_SIGN_SEED = fill(32, 9);
const INVITE_BOX_SEED = fill(32, 10);
const RECOVERY_SALT = fill(16, 11);
const RECOVERY_NONCE = fill(24, 12);
const INVITE_SECRET = fill(32, 13);
const INVITE_NONCE = fill(24, 14);
const EPOCH = 7;
const EVENT = { type: "FactAdded", text: "known answer" };
const INVITE_EXPIRES_AT = 1_800_000_000_000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECOVERY_CODE = "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG-HHHH";
const SITE = "https://commons.example";

// The Ed25519 public key for the all-0x01 seed matches other Ed25519
// implementations (checked against OpenSSL).
const SIGN_PUBLIC_KEY = "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w";
const BOX_PUBLIC_KEY = "YDRufJEaX2uhVBKRdMr-dbKUrDu9VUljL0jOxiZvhBA";
const MEMBER_ID = "xeIascn2Ai2Bw7JeNDbLfx33f5ZSrj4TEMKOYh3Ye0w";
const INVITE_KEY = "_RckOFqgx1tk-3jNYC-h2ZH96_drE8WO1wLqyDXp9hg";
const BUNDLE_ID = "OxDrNiGwN7-JOM3D1L1jDFFPVE2-ZuL2WUsGGJ6BKHg";
const PROJECT = "3m37dr8iaW-Rvg_QrJBeC_GAGilr9X3j9glIEp2hXP8";
const EVENT_ID = "dfa919a6901666e6d433c931524df1f715b9a9eda17fd025dd9380f7196db7a0";
const KEY_ID = "mZw28ES8yvqwrhaqDUvueMqZObkaCbqOAeBaeYvhNY4";
const ENCODED_FIELDS = "cwAAAAF0cwAAAAJhYm4AAAAIAAAAAAAAAAFiAAAAAv__";
const ENVELOPE_HASH = "_H09v4z3viFyZxAfjHz2yrSyANwj7CnG-u_8E4QIhPE";
const MANIFEST_HASH = "iX08oQ8B__gTltE4ejIjpqysuNuzaw-O322nbztHsU8";
const RECOVERY_KEY = "kYTTaebES5nIjtVciQTx1RyAOzGnLWgfjKXNXxMeCz8";
const INVITE_LINK =
  "https://commons.example/#join=3m37dr8iaW-Rvg_QrJBeC_GAGilr9X3j9glIEp2hXP8.DQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0";
const SEALED_KEY_PAYLOAD =
  '{"device":"iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w","epoch":8,"keyId":"mZw28ES8yvqwrhaqDUvueMqZObkaCbqOAeBaeYvhNY4","project":"3m37dr8iaW-Rvg_QrJBeC_GAGilr9X3j9glIEp2hXP8","projectKey":"BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ","v":1}';

const GENESIS = {
  v: 1,
  project: PROJECT,
  version: 1,
  prev: null,
  seed: "AwMDAwMDAwMDAwMDAwMDAw",
  epoch: 0,
  keyId: null,
  admins: [SIGN_PUBLIC_KEY],
  devices: [SIGN_PUBLIC_KEY],
  invites: [{ key: INVITE_KEY, expiresAt: INVITE_EXPIRES_AT, bundle: BUNDLE_ID }],
  signer: SIGN_PUBLIC_KEY,
  sig: "Dv2Yd5IVC4w_3Tb67YCVtGHPQMzD_loXfmDrS5UqxJ3JlHMPLTGqyZJHSpvXaUR7OMCp9Mj-UuAIXXEx7x3PBg",
} as const;

const ENVELOPE = {
  v: 1,
  project: PROJECT,
  epoch: EPOCH,
  keyId: KEY_ID,
  eventId: EVENT_ID,
  author: MEMBER_ID,
  device: SIGN_PUBLIC_KEY,
  nonce: "BgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYG",
  ciphertext: "u3MWV0kowV8mS0sq-jxlIvFery806mTQC6PDWFWawOqLpIYKaaz_xgIY-Q4pJdwBqyp_ITupvDirog",
  sig: "-wy2SBZ-uxmWvcL1GPFTDyKS6yUys-jyh4d5iVxcA6FHWt3PGvjLUGOMeYdze702g1qJCzIrBmU9a0L0jm4wAA",
} as const;

const KEY_RECORD = {
  v: 1,
  eventId: EVENT_ID,
  epoch: EPOCH,
  keyId: KEY_ID,
  device: SIGN_PUBLIC_KEY,
  wrappedKey:
    "CAgICAgICAgICAgICAgICAgICAgICAgI_nQoGM-CyURknJZ1ENvASngqY1u92oh9RtWDivy0UUI72Cenxjh-a8mUiHRFJd55",
  sig: "DH8ps3wMM_3CBGQu1laEodixvpMdP1LMXXc8iW-ve8vUhk2hsjcaatcdB1_S4kzTAf7hNDTjbYRy-TgModvYBA",
} as const;

const INVITE_BUNDLE = {
  v: 1,
  id: BUNDLE_ID,
  nonce: "Dg4ODg4ODg4ODg4ODg4ODg4ODg4ODg4O",
  ciphertext:
    "2lMguToX9bNTfX4l-Ao3iDO03BKg9w2HuOrPUWhsM0m84zXLmnpnH5MYC2IWjH0Tjs49bbB00K5wBRHqvLVyGdxcDZ2za8oGI9aE1Lsy0VUqlPHzuqHDixOJldAQjHYNi-XfGWGuS2KCKLYW0phBDY3GjGmeuh_ic2OIyYFWLw_BTcmdbECfSVn6ZcTXpcPjBCno32nREno4K8cVscn_UlSE4C0N71288iTX_R1f7fmUznsvEfqpR0ftgWqiQ70yJvrhNfYp7femOMGZ2moI1iyME9yHpkUz9cUrpdhbXZ-fX2wU2QN1s82pUn7g4jO7neyPGaeg_DTOx44FvJ5JRdFaoKWso4H9jKrPGGUvHZFo2IQsG0btIvS8T6d6Is--D-DcxSZikccCtx3l0-YzQHiXmcVTzYo39RNZXg4XBIrAyowaKkxImYvNVZvK4CuZWF2MqUziL0HpjZTfM6E4RNTSlutREmk12LRTSP-ELKYfmFfqafpbxBxcH6wTj38zH7sVfNL3BNyU398i11M3UE0cV8PKqeiE0lVvCke5",
} as const;

const RECOVERY_KIT = {
  v: 1,
  alg: "argon2id13",
  opslimit: 2,
  memlimit: 67108864,
  salt: "CwsLCwsLCwsLCwsLCwsLCw",
  nonce: "DAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  ciphertext:
    "JslcpI4I5uOOTJCo5r6r41XvJCcJCryBNMphJRnhJkMjT2KlAzNwnQCjbfdJKOamL-CgNge2NLL1gx6V2dTepvdXioQECVBjwQCbfujV7QdnZVWQ8m1ZMsnyi4xjMCaYdcZzpawAkKNQmVodl-FnPzUFeaZt6t73Pfiv1s8nVr6zDQ_Jkn3H-4-dFCUq8GT_3uS-gp5n-VJLs0GzRmSUlNarcguNFls5B5rlQk7kBKXB9HO1kyA78R_Z1ewR5TJdD6B4ITf7ChLmMKHIddyYFodolD-RLFHjg6luuE40ddKzU_jyamjEzfBkCtGhRopNBE_VvA3g-gubabLUj4vcmO3D8BVTk-w8DuyPbYK528TZnPRoKBfskl5VwN8Wtmg1IsFq0klButs05y6HknRMpVPBPMA_1ByqT4AG6YFz21uuz-iQsjW3xAd4cfP_ME7egKMzYbkMF_lDhdFQSXvPUlGzbiTpFyJYMZoIJQ4ok_gOguzbQwKAmriOPjPR1TPAOwE3vzmu8so4N8sfSLR7Yxdi6ybfLMkPfuMnFJpB0_wvC6O9fe-brAplgq8LpqfRuNJApQtKiaDRXjmMeIwC_lzxBOc6yB7Iu4il",
} as const;

// RFC 8032 section 7.1, test 1: the empty message.
const RFC8032_SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const RFC8032_PUBLIC = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const RFC8032_SIGNATURE =
  "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";

function fixedKeys() {
  return deviceKeysFromSeeds(SIGN_SEED, BOX_SEED);
}

describe("known-answer vectors", () => {
  it("libsodium's Ed25519 matches RFC 8032", async () => {
    const sodium = await getSodium();
    const pair = sodium.crypto_sign_seed_keypair(sodium.from_hex(RFC8032_SECRET));
    expect(sodium.to_hex(pair.publicKey)).toBe(RFC8032_PUBLIC);
    expect(sodium.to_hex(sodium.crypto_sign_detached(new Uint8Array(0), pair.privateKey))).toBe(
      RFC8032_SIGNATURE,
    );
  });

  it("device keys, member ID, and device ID", async () => {
    const keys = await fixedKeys();
    expect(await toBase64Url(keys.sign.publicKey)).toBe(SIGN_PUBLIC_KEY);
    expect(await toBase64Url(keys.box.publicKey)).toBe(BOX_PUBLIC_KEY);
    expect(await memberIdOf(keys.sign.publicKey)).toBe(MEMBER_ID);
    expect(await deviceIdOf(keys.sign.publicKey)).toBe(SIGN_PUBLIC_KEY);
  });

  it("the typed, length-prefixed field encoding", async () => {
    expect(await toBase64Url(encodeFields("t", ["ab", 1, fill(2, 255)]))).toBe(ENCODED_FIELDS);
  });

  it("the first manifest, its hash, and the project ID derived from it", async () => {
    const keys = await fixedKeys();
    const invite = await deviceKeysFromSeeds(INVITE_SIGN_SEED, INVITE_BOX_SEED);
    expect(await deviceIdOf(invite.sign.publicKey)).toBe(INVITE_KEY);
    expect(await inviteBundleId(INVITE_SECRET)).toBe(BUNDLE_ID);
    const { project, genesis } = await createProjectWith(
      {
        admins: [SIGN_PUBLIC_KEY],
        devices: [SIGN_PUBLIC_KEY],
        invites: [{ key: INVITE_KEY, expiresAt: INVITE_EXPIRES_AT, bundle: BUNDLE_ID }],
      },
      keys.sign,
      PROJECT_SEED,
    );
    expect(project).toBe(PROJECT);
    expect(genesis).toEqual(GENESIS);
    expect(await manifestHash(genesis)).toBe(MANIFEST_HASH);
    await verifyManifest(GENESIS, null);
  });

  it("the key ID", async () => {
    expect(await projectKeyId(PROJECT, EPOCH, PROJECT_KEY)).toBe(KEY_ID);
  });

  it("the envelope, its key record, and its hash", async () => {
    const keys = await fixedKeys();
    const eventBytes = canonicalBytes(EVENT);
    expect(await testEventId(eventBytes)).toBe(EVENT_ID);
    const sealed = await sealEnvelopeWith(
      {
        eventBytes,
        eventId: EVENT_ID,
        project: PROJECT,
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
      projectKeyFor: (epoch, keyId) =>
        epoch === EPOCH && keyId === KEY_ID ? PROJECT_KEY : undefined,
      isAuthorDevice: (author, device) =>
        author === MEMBER_ID && device === SIGN_PUBLIC_KEY ? "device" : false,
      isMemberAdded: isTestMemberAdded,
      eventIdOf: testEventId,
    });
    expect(opened.eventBytes).toEqual(canonicalBytes(EVENT));
  });

  it("the invite link and bundle", async () => {
    const created = await createInviteWith(
      {
        site: SITE,
        project: PROJECT,
        epoch: EPOCH,
        projectKey: PROJECT_KEY,
        members: [{ member: MEMBER_ID }],
        now: INVITE_EXPIRES_AT - INVITE_TTL_MS,
      },
      { secret: INVITE_SECRET, inviteSeed: INVITE_SIGN_SEED, nonce: INVITE_NONCE },
    );
    expect(created.link).toBe(INVITE_LINK);
    expect(created.bundle).toEqual(INVITE_BUNDLE);
    expect(created.manifestEntry).toEqual(GENESIS.invites[0]);
    const { project, secret } = await parseInviteLink(INVITE_LINK);
    const contents = await openInviteBundle({ bundle: INVITE_BUNDLE, secret, project, now: 0 });
    expect(contents.projectKey).toEqual(PROJECT_KEY);
    expect(contents.keyId).toBe(KEY_ID);
    expect(await deviceIdOf(contents.inviteKeys.publicKey)).toBe(INVITE_KEY);
  });

  it("the payload sealed to each device in a rotation", async () => {
    const payload = await sealedKeyPayload(
      PROJECT,
      EPOCH + 1,
      KEY_ID,
      SIGN_PUBLIC_KEY,
      PROJECT_KEY,
    );
    expect(fromUtf8(payload)).toBe(SEALED_KEY_PAYLOAD);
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
