// Shape checks for untrusted plain objects. Each throws CryptoFormatError.

import { PUBLIC_KEY_PATTERN } from "../events.js";
import { EVENT_ID_PATTERN, MEMBER_ID_PATTERN, PROJECT_ID_PATTERN } from "../ids.js";
import { CryptoFormatError, fromBase64Url } from "./bytes.js";

/** The most entries any list in a signed record may have, so parsing stays cheap. */
export const MAX_LIST_LENGTH = 1024;

export function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CryptoFormatError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function checkString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new CryptoFormatError(`${field} must be a string`);
  }
  return value;
}

export function checkEpoch(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CryptoFormatError("epoch must be a non-negative safe integer");
  }
  return value;
}

/** A time in ms since the Unix epoch. */
export function checkTime(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CryptoFormatError(`${field} must be a non-negative integer`);
  }
  return value;
}

/**
 * A derived project ID: BLAKE2b-256 of the first manifest, as 43 base64url
 * characters (LLD-05). Narrower than LLD-02's `PROJECT_ID_PATTERN`. It may
 * start with "-"; command lines take it as `--project=<id>`.
 */
export const DERIVED_PROJECT_ID_PATTERN = PUBLIC_KEY_PATTERN;

/**
 * A project ID of LLD-02's shape. Per-event functions (seal, open, key IDs)
 * take this, so stored events of any project can be sealed and opened.
 */
export function checkProjectId(value: unknown): string {
  if (typeof value !== "string" || !PROJECT_ID_PATTERN.test(value)) {
    throw new CryptoFormatError("project must be a project ID");
  }
  return value;
}

/**
 * A derived project ID, for project-level entry points: manifests, the
 * relay gate, membership, invites, and key-record stores. A random or
 * hand-made ID fails here, at the first such call, not later at the relay.
 */
export function checkDerivedProjectId(value: unknown): string {
  if (typeof value !== "string" || !DERIVED_PROJECT_ID_PATTERN.test(value)) {
    throw new CryptoFormatError("project must be a derived project ID (43 base64url characters)");
  }
  return checkProjectId(value);
}

export function checkMemberId(value: unknown, field = "author"): string {
  if (typeof value !== "string" || !MEMBER_ID_PATTERN.test(value)) {
    throw new CryptoFormatError(`${field} must be a member ID`);
  }
  return value;
}

/** Event IDs are LLD-02's: SHA-256 of the canonical event, as lowercase hex. */
export function checkEventId(value: unknown): string {
  if (typeof value !== "string" || !EVENT_ID_PATTERN.test(value)) {
    throw new CryptoFormatError("eventId must be an event ID");
  }
  return value;
}

/** A base64url string that decodes to exactly `length` bytes. Returns the text. */
export async function checkBase64Url(
  value: unknown,
  field: string,
  length: number,
): Promise<string> {
  const text = checkString(value, field);
  await fromBase64Url(text, field, length);
  return text;
}

export function checkLength(bytes: Uint8Array, length: number, what: string): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
    throw new CryptoFormatError(`${what} must be ${length} bytes`);
  }
}

/**
 * Reads a list of base64url keys that must be strictly increasing, so each
 * set of keys has one encoding and uniqueness is checked in the same pass.
 */
export async function checkSortedKeys(
  value: unknown,
  field: string,
  length: number,
): Promise<string[]> {
  if (!Array.isArray(value)) {
    throw new CryptoFormatError(`${field} must be an array`);
  }
  if (value.length > MAX_LIST_LENGTH) {
    throw new CryptoFormatError(`${field} has more than ${MAX_LIST_LENGTH} entries`);
  }
  const keys: string[] = [];
  let previous: string | undefined;
  for (const item of value) {
    const key = await checkBase64Url(item, field, length);
    if (previous !== undefined && key <= previous) {
      throw new CryptoFormatError(`${field} must be sorted and unique`);
    }
    keys.push(key);
    previous = key;
  }
  return keys;
}
