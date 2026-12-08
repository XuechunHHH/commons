// The sync protocol between a device and the relay (LLD-04): JSON messages
// over one WebSocket per device, with binary fields as unpadded base64url.
// Both sides parse every message with these schemas, so a malformed message
// is refused before any of its fields is used.
//
// One connection serves one project, named in the URL path
// (`/v1/projects/<project>`). The relay opens with a `challenge`; the device
// signs it in `hello`, which proves it holds a key in the project's
// manifest. After `hello`, the relay answers `need`, and the two exchange
// `ids`, `want`, and `put` until each has every event; then the relay pushes
// each accepted `put` to the project's other connections.

import { z } from "zod";
import { blake2b256, encodeFields, fromBase64Url, toBase64Url } from "../crypto/bytes.js";
import {
  checkSigningKeyLengths,
  SIGN_PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  type SigningKeyPair,
} from "../crypto/keys.js";
import { getSodium } from "../crypto/sodium.js";
import { EVENT_ID_PATTERN, PROJECT_ID_PATTERN } from "../ids.js";
import { BUCKET_PATTERN } from "./buckets.js";

/** The URL path prefix of a project's connection. The project ID follows it. */
export const PROJECT_PATH_PREFIX = "/v1/projects/";

/** The largest message either side sends or accepts, in UTF-16 code units of JSON text. */
export const MAX_MESSAGE_LENGTH = 1024 * 1024;
/**
 * The longest hello an honest device sends, with room to spare. A project at
 * the author cap has MAX_BUCKETS buckets, and with 43-character member IDs
 * and hashes its hello is about 385,000 characters.
 */
export const MAX_HELLO_LENGTH = 512 * 1024;
/** The largest envelope the relay accepts, as JSON text. */
export const MAX_ENVELOPE_LENGTH = 64 * 1024;
/** The largest invite bundle the relay accepts, as JSON text. */
export const MAX_BUNDLE_LENGTH = 64 * 1024;
/** The most envelopes, or key records, in one `put`. */
export const MAX_PUT_ENVELOPES = 100;
/** The most event IDs in one `ids`, `want`, `ack`, or `retract`. */
export const MAX_IDS_PER_MESSAGE = 5_000;
/** The most buckets in one `hello` or `need`: 16 per author for 256 authors. */
export const MAX_BUCKETS = 4_096;
/** Random bytes in a challenge. */
export const CHALLENGE_BYTES = 32;

const HELLO_SIG_TAG = "commons/relay-hello/v1";

/**
 * Why the relay refused something. These are wire values: stable codes that
 * never change meaning. Show the person `REJECT_MESSAGES[reason]` instead.
 */
export const REJECT_REASONS = [
  // From RelayGate (LLD-05).
  "malformed",
  "another project",
  "signer is not in the manifest",
  "invite already used",
  "invite expired",
  "invite is for another epoch",
  "signature does not verify",
  // From the relay.
  "event already stored",
  "envelope too large",
  "project storage full",
  "rate limited",
  "key record refused",
  "not joined",
  "hello refused",
  "unknown project",
  "manifest refused",
  "manifest gap",
  "bundle refused",
  "invite key may not do this",
  "too many connections",
  "relay project limit reached",
  "relay busy",
  "relay error",
] as const;

export type RejectReason = (typeof REJECT_REASONS)[number];

/** What the app shows for each reject reason: what happened, and what to do. */
export const REJECT_MESSAGES: Readonly<Record<RejectReason, string>> = {
  malformed:
    "The relay could not read this change, so it will not sync. It is still saved on this device.",
  "another project":
    "The relay refused this change because it was sent for another project, so it will not sync. It is still saved on this device.",
  "signer is not in the manifest":
    "The relay does not accept the device or member that signed this change, so it will not sync. It is still saved on this device. If this device is still in the project, ask an admin to check its membership.",
  "invite already used": "This invite was already used. Ask for a new one.",
  "invite expired": "This invite has expired. Ask for a new one.",
  "invite is for another epoch": "This invite is out of date. Ask for a new one.",
  "signature does not verify":
    "This change's signature is not valid, so the relay refused it and it will not sync. It is still saved on this device.",
  "event already stored":
    "The relay already holds a different change with the same ID, so this one will not sync. It is still saved on this device.",
  "envelope too large":
    "This change is too large for the relay, so it will not sync. It is still saved on this device. Try splitting it into smaller changes.",
  "project storage full":
    "This project has reached a limit of this relay: its storage, or the number of members it can hold. New changes are saved on your devices but will not sync to this relay.",
  "rate limited": "Too many messages at once. Commons will slow down and try again.",
  "key record refused": "The relay could not check this change's key. Commons will try again.",
  "not joined": "This device is still connecting. Commons will try again.",
  "hello refused":
    "The relay does not list this device in this project. If you just joined, an admin still needs to let you in; otherwise ask an admin to add this device again.",
  "unknown project": "The relay does not know this project yet. Commons will send it.",
  "manifest refused": "The relay refused a membership update this device sent.",
  "manifest gap": "The relay is missing a membership update. Commons will send it.",
  "bundle refused": "The relay refused this invite. Create a new one.",
  "invite key may not do this":
    "An invite can only add its new member, so the relay refused this change and it will not sync. It is still saved on this device.",
  "too many connections":
    "This project has too many connections to the relay right now. Commons will try again.",
  "relay project limit reached":
    "The relay is full and cannot take this project yet. Your changes are saved on this device. Commons will keep trying, but they will not sync until the relay has room.",
  "relay busy":
    "The relay is busy. Your changes are saved on this device, and Commons will try again when the relay allows, which can take up to a day.",
  "relay error": "The relay had an error. Commons will try again.",
};

/** What the app shows when sync stops because this device was removed from the project. */
export const REMOVED_MESSAGE =
  "This device was removed from the project. It keeps what it already has, but it no longer sends or receives changes.";

/** Reasons whose message is about one change, so a reject without an event ID needs other text. */
const CHANGE_REJECTS: ReadonlySet<RejectReason> = new Set<RejectReason>([
  "malformed",
  "another project",
  "signer is not in the manifest",
  "signature does not verify",
  "event already stored",
  "envelope too large",
  "key record refused",
  "invite key may not do this",
]);

/** What the app shows for a reject that names no change, for a reason in CHANGE_REJECTS. */
export const UNNAMED_REJECT_MESSAGE =
  "The relay refused a message from this device. Your changes are saved on this device.";

/** The longest "relay busy" wait that is only a moment, in ms: under it the app says so. */
export const BRIEF_WAIT_MS = 60_000;

/** What the app shows when the relay is busy for a moment. */
export const BRIEFLY_BUSY_MESSAGE =
  "The relay is busy for a moment. Your changes are saved on this device, and Commons will try again shortly.";

/**
 * What the app shows for a reject. A reject without an event ID gets text
 * that names no change, and a short "relay busy" wait says it is short.
 */
export function rejectMessage(
  reason: RejectReason,
  context: { readonly eventId?: string | null; readonly retryAfterMs?: number } = {},
): string {
  if (context.eventId === null && CHANGE_REJECTS.has(reason)) {
    return UNNAMED_REJECT_MESSAGE;
  }
  if (
    reason === "relay busy" &&
    context.retryAfterMs !== undefined &&
    context.retryAfterMs <= BRIEF_WAIT_MS
  ) {
    return BRIEFLY_BUSY_MESSAGE;
  }
  return REJECT_MESSAGES[reason];
}

/**
 * Reasons that will not pass by trying again soon. The client reports them
 * through `onReject` and stops resending until the next connection.
 */
export const STALLED_REJECTS: ReadonlySet<RejectReason> = new Set<RejectReason>([
  "project storage full",
  "relay project limit reached",
]);

/** WebSocket close codes the relay and the client use. 4000 to 4999 are free for applications. */
export const CLOSE_CODES = {
  normal: 1000,
  policy: 1008,
  tooBig: 1009,
  error: 1011,
  tryAgainLater: 1013,
  /** This device's key left the project's manifest. */
  removed: 4003,
  /** This invite left the manifest or expired, usually because an admin let its device in. */
  inviteClosed: 4004,
  helloTimeout: 4008,
  tooManyConnections: 4029,
  expired: 4040,
} as const;

/**
 * Reasons that will not change if the device sends the same envelope again.
 * The sync client drops such an envelope from its outbox; it keeps the
 * others and sends them again later.
 */
export const PERMANENT_REJECTS: ReadonlySet<RejectReason> = new Set<RejectReason>([
  "malformed",
  "another project",
  "signer is not in the manifest",
  "invite already used",
  "invite expired",
  "invite is for another epoch",
  "signature does not verify",
  "event already stored",
  "envelope too large",
  "invite key may not do this",
]);

const eventId = z.string().regex(EVENT_ID_PATTERN);
const eventIds = z.array(eventId).max(MAX_IDS_PER_MESSAGE);
const projectId = z.string().regex(PROJECT_ID_PATTERN);
const base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const bucket = z.string().regex(BUCKET_PATTERN);
const version = z.int().nonnegative();
// Envelopes, key records, manifests, and bundles are checked by the crypto
// module (LLD-05); here they only need to be objects.
const object = z.record(z.string(), z.unknown());
const buckets = z
  .record(bucket, base64Url)
  .refine((value) => Object.keys(value).length <= MAX_BUCKETS, "too many buckets");

const put = z.strictObject({
  type: z.literal("put"),
  envelopes: z.array(object).max(MAX_PUT_ENVELOPES),
  keyRecords: z.array(object).max(MAX_PUT_ENVELOPES),
});
const ids = z.strictObject({ type: z.literal("ids"), bucket, eventIds });
const want = z.strictObject({ type: z.literal("want"), eventIds });
const manifest = z.strictObject({ type: z.literal("manifest"), signed: object });

const clientMessage = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("hello"),
    project: projectId,
    device: base64Url,
    manifestVersion: version,
    buckets,
    sig: base64Url,
  }),
  ids,
  want,
  put,
  manifest,
  z.strictObject({ type: z.literal("invite.put"), bundle: object }),
  z.strictObject({ type: z.literal("invite.get"), id: base64Url }),
  z.strictObject({ type: z.literal("retract"), eventIds }),
]);

const relayMessage = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("challenge"),
    nonce: base64Url,
    manifestVersion: version,
  }),
  z.strictObject({
    type: z.literal("need"),
    buckets: z.array(bucket).max(MAX_BUCKETS),
    via: z.enum(["device", "invite"]),
  }),
  ids,
  want,
  put,
  z.strictObject({ type: z.literal("ack"), eventIds }),
  // The answer to `retract`: the IDs whose key records the relay deleted.
  z.strictObject({ type: z.literal("retracted"), eventIds }),
  z.strictObject({
    type: z.literal("reject"),
    eventId: eventId.nullable(),
    reason: z.enum(REJECT_REASONS),
    manifestVersion: version.optional(),
    /** With "relay busy": how long to wait before trying again, in ms. */
    retryAfterMs: z.int().nonnegative().optional(),
  }),
  manifest,
  z.strictObject({ type: z.literal("invite"), id: base64Url, bundle: object.nullable() }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;
export type RelayMessage = z.infer<typeof relayMessage>;
export type HelloMessage = Extract<ClientMessage, { type: "hello" }>;
export type PutMessage = z.infer<typeof put>;

/** Thrown when a message is not JSON, too long, or does not match its schema. */
export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

function parseWith<T>(schema: z.ZodType<T>, text: unknown): T {
  if (typeof text !== "string") {
    throw new ProtocolError("message must be text");
  }
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new ProtocolError("message is too long");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError("message is not JSON");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    // Names the first bad field's path only, never a value from the sender.
    const path = result.error.issues[0]?.path.map(String).join(".") ?? "";
    throw new ProtocolError(`message does not match the protocol at "${path}"`);
  }
  return result.data;
}

/** Parses a message a device sent. The relay calls this. */
export function parseClientMessage(text: unknown): ClientMessage {
  return parseWith(clientMessage, text);
}

/** Parses a message the relay sent. A device calls this. */
export function parseRelayMessage(text: unknown): RelayMessage {
  return parseWith(relayMessage, text);
}

/** Encodes a message. Both sides send only what this returns. */
export function encodeMessage(message: ClientMessage | RelayMessage): string {
  return JSON.stringify(message);
}

/** The WebSocket path of a project. */
export function projectPath(project: string): string {
  if (!PROJECT_ID_PATTERN.test(project)) {
    throw new TypeError("not a project ID");
  }
  return `${PROJECT_PATH_PREFIX}${project}`;
}

/** The project ID in a request path, or undefined if the path is not a project's. */
export function projectFromPath(path: string): string | undefined {
  if (!path.startsWith(PROJECT_PATH_PREFIX)) {
    return undefined;
  }
  const project = path.slice(PROJECT_PATH_PREFIX.length);
  return PROJECT_ID_PATTERN.test(project) ? project : undefined;
}

/** A fresh random challenge nonce, base64url. */
export async function newChallenge(): Promise<string> {
  const sodium = await getSodium();
  return toBase64Url(sodium.randombytes_buf(CHALLENGE_BYTES));
}

function helloDigest(project: string, device: string, nonce: string): Promise<Uint8Array> {
  return blake2b256(encodeFields(HELLO_SIG_TAG, [project, device, nonce]));
}

/**
 * Signs a challenge for `hello`, with the device key (or an invite key while
 * joining). The signature binds the project and the relay's random nonce, so
 * it is good for this connection only.
 */
export async function signHello(
  project: string,
  nonce: string,
  signer: SigningKeyPair,
): Promise<{ device: string; sig: string }> {
  const sodium = await getSodium();
  checkSigningKeyLengths(signer);
  const device = await toBase64Url(signer.publicKey);
  const sig = sodium.crypto_sign_detached(
    await helloDigest(project, device, nonce),
    signer.secretKey,
  );
  return { device, sig: await toBase64Url(sig) };
}

/** Whether `sig` is `device`'s signature over this project and nonce. Never throws. */
export async function verifyHello(
  project: string,
  nonce: string,
  device: string,
  sig: string,
): Promise<boolean> {
  try {
    const sodium = await getSodium();
    const key = await fromBase64Url(device, "device", SIGN_PUBLIC_KEY_BYTES);
    const signature = await fromBase64Url(sig, "sig", SIGNATURE_BYTES);
    return sodium.crypto_sign_verify_detached(
      signature,
      await helloDigest(project, device, nonce),
      key,
    );
  } catch {
    return false;
  }
}
