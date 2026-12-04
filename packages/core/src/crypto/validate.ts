// Shape checks for untrusted plain objects. Each throws CryptoFormatError.

import { CryptoFormatError } from "./bytes.js";

/** Event IDs come from LLD-02. Any printable ASCII up to 256 characters is accepted. */
const EVENT_ID_PATTERN = /^[\x21-\x7e]{1,256}$/;
/** Project and member IDs are base64url. */
const BASE64URL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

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

export function checkBase64UrlId(value: unknown, field: string): string {
  if (typeof value !== "string" || !BASE64URL_ID_PATTERN.test(value)) {
    throw new CryptoFormatError(`${field} must be a base64url ID`);
  }
  return value;
}

export function checkEventId(value: unknown): string {
  if (typeof value !== "string" || !EVENT_ID_PATTERN.test(value)) {
    throw new CryptoFormatError("eventId must be 1 to 256 printable ASCII characters");
  }
  return value;
}

export function checkLength(bytes: Uint8Array, length: number, what: string): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
    throw new CryptoFormatError(`${what} must be ${length} bytes`);
  }
}
