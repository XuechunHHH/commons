// Invite links and invite bundles. The link carries a one-time secret in the
// URL fragment. The secret names the bundle on the relay (by its hash) and
// derives the key that decrypts it. The bundle holds what a new device needs
// to join with no other member online.

import {
  blake2b256,
  CryptoFormatError,
  CryptoVerifyError,
  encodeFields,
  fromBase64Url,
  fromUtf8,
  toBase64Url,
} from "./bytes.js";
import { type CanonicalValue, canonicalBytes } from "./canonical.js";
import { AEAD_NONCE_BYTES } from "./envelope.js";
import {
  deviceIdOf,
  SIGN_PUBLIC_KEY_BYTES,
  SIGN_SECRET_KEY_BYTES,
  type SigningKeyPair,
  SYMMETRIC_KEY_BYTES,
} from "./keys.js";
import type { InviteEntry } from "./manifest.js";
import { getSodium } from "./sodium.js";
import { asRecord, checkBase64UrlId, checkEpoch, checkLength, checkString } from "./validate.js";

/** How long an invite works unless the caller says otherwise: 7 days, in ms. */
export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The invite secret is a `crypto_kdf` master key: 32 random bytes. */
export const INVITE_SECRET_BYTES = 32;
export const INVITE_BUNDLE_VERSION = 1;
/** The URL fragment key, as in `#join=<projectId>.<inviteSecret>`. */
export const JOIN_FRAGMENT_KEY = "join";

/** `crypto_kdf` context: exactly 8 characters. */
const INVITE_KDF_CONTEXT = "cmInvite";
const BUNDLE_KEY_SUBKEY_ID = 1;
const BUNDLE_AD_TAG = "commons/invite-bundle/v1";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** What the relay stores under `id`. `id` is BLAKE2b-256 of the invite secret. */
export interface InviteBundle {
  readonly v: 1;
  readonly id: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

/** What a new device learns from the bundle. */
export interface InviteContents {
  readonly project: string;
  readonly epoch: number;
  readonly projectKey: Uint8Array;
  /** The member list, as the caller passed it to `createInvite`. */
  readonly members: CanonicalValue;
  /** The one-time key that signs the new member's `MemberAdded`. */
  readonly inviteKeys: SigningKeyPair;
  readonly expiresAt: number;
}

export interface CreateInviteInput {
  /** The web app's origin, such as `https://commons.example`. Only the origin is used. */
  readonly site: string;
  readonly project: string;
  readonly epoch: number;
  readonly projectKey: Uint8Array;
  readonly members: CanonicalValue;
  /** ms since the Unix epoch. */
  readonly now: number;
  readonly ttlMs?: number;
}

export interface CreatedInvite {
  /** Show this to the person, once. Never send it to a server. */
  readonly link: string;
  /** Store this on the relay under `bundle.id`. */
  readonly bundle: InviteBundle;
  /** Add this to the next relay manifest. */
  readonly manifestEntry: InviteEntry;
}

export async function createInvite(input: CreateInviteInput): Promise<CreatedInvite> {
  const sodium = await getSodium();
  checkBase64UrlId(input.project, "project");
  checkEpoch(input.epoch);
  checkLength(input.projectKey, SYMMETRIC_KEY_BYTES, "project key");
  const ttlMs = input.ttlMs ?? DEFAULT_INVITE_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new CryptoFormatError("ttlMs must be a positive integer");
  }
  const expiresAt = input.now + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new CryptoFormatError("invite expiry is out of range");
  }
  const origin = siteOrigin(input.site);

  const secret = sodium.randombytes_buf(INVITE_SECRET_BYTES);
  const invite = sodium.crypto_sign_keypair();
  const id = await inviteBundleId(secret);
  const key = await bundleKey(secret);
  try {
    const plaintext = canonicalBytes({
      v: INVITE_BUNDLE_VERSION,
      project: input.project,
      epoch: input.epoch,
      projectKey: await toBase64Url(input.projectKey),
      members: input.members,
      invitePublicKey: await toBase64Url(invite.publicKey),
      inviteSecretKey: await toBase64Url(invite.privateKey),
      expiresAt,
    });
    const nonce = sodium.randombytes_buf(AEAD_NONCE_BYTES);
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      plaintext,
      bundleAssociatedData(input.project, id),
      null,
      nonce,
      key,
    );
    sodium.memzero(plaintext);
    const link = `${origin}/#${JOIN_FRAGMENT_KEY}=${input.project}.${await toBase64Url(secret)}`;
    return {
      link,
      bundle: {
        v: INVITE_BUNDLE_VERSION,
        id,
        nonce: await toBase64Url(nonce),
        ciphertext: await toBase64Url(ciphertext),
      },
      manifestEntry: { key: await deviceIdOf(invite.publicKey), expiresAt, bundle: id },
    };
  } finally {
    sodium.memzero(key);
    sodium.memzero(secret);
    sodium.memzero(invite.privateKey);
  }
}

/** Reads `#join=<projectId>.<inviteSecret>` from an invite link. */
export async function parseInviteLink(
  link: string,
): Promise<{ readonly project: string; readonly secret: Uint8Array }> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new CryptoFormatError("invite link is not a URL");
  }
  const fragment = new URLSearchParams(url.hash.slice(1)).get(JOIN_FRAGMENT_KEY);
  if (fragment === null) {
    throw new CryptoFormatError("invite link has no join fragment");
  }
  const parts = fragment.split(".");
  if (parts.length !== 2) {
    throw new CryptoFormatError("invite link fragment must be <projectId>.<inviteSecret>");
  }
  const [project, secretText] = parts as [string, string];
  checkBase64UrlId(project, "project");
  const secret = await fromBase64Url(secretText, "invite secret", INVITE_SECRET_BYTES);
  return { project, secret };
}

/** Where the bundle lives on the relay: BLAKE2b-256 of the secret, base64url. */
export async function inviteBundleId(secret: Uint8Array): Promise<string> {
  checkLength(secret, INVITE_SECRET_BYTES, "invite secret");
  return toBase64Url(await blake2b256(secret));
}

export interface OpenInviteInput {
  readonly bundle: unknown;
  readonly secret: Uint8Array;
  /** The project named in the link. */
  readonly project: string;
  /** ms since the Unix epoch. */
  readonly now: number;
}

/**
 * Decrypts an invite bundle. Throws `CryptoVerifyError` if the bundle is not
 * the one the secret names, does not decrypt, is for another project, or has
 * expired.
 *
 * The expiry check here runs on the joining client, so it is not a
 * confidentiality control: whoever holds the link and a copy of the bundle
 * can read the epoch's project key. Single use and expiry hold because the
 * relay accepts one event per invite key (`RelayGate.check`) and deletes the
 * bundle once the invite is spent or expired (`GateResult.bundle`,
 * `RelayGate.closedInvites`).
 */
export async function openInviteBundle(input: OpenInviteInput): Promise<InviteContents> {
  const sodium = await getSodium();
  const record = asRecord(input.bundle, "invite bundle");
  if (record.v !== INVITE_BUNDLE_VERSION) {
    throw new CryptoFormatError("unsupported invite bundle version");
  }
  const id = checkString(record.id, "id");
  if (id !== (await inviteBundleId(input.secret))) {
    throw new CryptoVerifyError("invite bundle does not match the secret");
  }
  const nonce = await fromBase64Url(record.nonce, "nonce", AEAD_NONCE_BYTES);
  const ciphertext = await fromBase64Url(record.ciphertext, "ciphertext");
  const key = await bundleKey(input.secret);
  let plaintext: Uint8Array;
  try {
    plaintext = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      ciphertext,
      bundleAssociatedData(input.project, id),
      nonce,
      key,
    );
  } catch {
    throw new CryptoVerifyError("invite bundle does not decrypt");
  } finally {
    sodium.memzero(key);
  }

  let contents: Record<string, unknown>;
  try {
    contents = asRecord(JSON.parse(fromUtf8(plaintext)), "invite contents");
  } finally {
    sodium.memzero(plaintext);
  }
  if (contents.v !== INVITE_BUNDLE_VERSION) {
    throw new CryptoFormatError("unsupported invite contents version");
  }
  if (contents.project !== input.project) {
    throw new CryptoVerifyError("invite is for another project");
  }
  const expiresAt = contents.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    throw new CryptoFormatError("invite expiresAt must be an integer");
  }
  if (input.now >= expiresAt) {
    throw new CryptoVerifyError("invite expired");
  }
  const publicKey = await fromBase64Url(
    contents.invitePublicKey,
    "invitePublicKey",
    SIGN_PUBLIC_KEY_BYTES,
  );
  const secretKey = await fromBase64Url(
    contents.inviteSecretKey,
    "inviteSecretKey",
    SIGN_SECRET_KEY_BYTES,
  );
  const rebuilt = sodium.crypto_sign_seed_keypair(sodium.crypto_sign_ed25519_sk_to_seed(secretKey));
  if (!sodium.memcmp(rebuilt.publicKey, publicKey)) {
    throw new CryptoFormatError("invite public key does not match its secret key");
  }
  return {
    project: input.project,
    epoch: checkEpoch(contents.epoch),
    projectKey: await fromBase64Url(contents.projectKey, "projectKey", SYMMETRIC_KEY_BYTES),
    members: (contents.members ?? null) as CanonicalValue,
    inviteKeys: { publicKey, secretKey },
    expiresAt,
  };
}

function bundleKey(secret: Uint8Array): Promise<Uint8Array> {
  checkLength(secret, INVITE_SECRET_BYTES, "invite secret");
  return getSodium().then((sodium) =>
    sodium.crypto_kdf_derive_from_key(
      SYMMETRIC_KEY_BYTES,
      BUNDLE_KEY_SUBKEY_ID,
      INVITE_KDF_CONTEXT,
      secret,
    ),
  );
}

function bundleAssociatedData(project: string, id: string): Uint8Array {
  return encodeFields(BUNDLE_AD_TAG, [project, id]);
}

/** The origin of the web app. HTTPS, or HTTP on this machine only. */
function siteOrigin(site: string): string {
  let url: URL;
  try {
    url = new URL(site);
  } catch {
    throw new CryptoFormatError("site is not a URL");
  }
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !local) {
    throw new CryptoFormatError("site must use https");
  }
  return url.origin;
}
