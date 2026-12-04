// Byte helpers shared by the crypto module: base64url, UTF-8, and the
// length-prefixed field encoding used for associated data and signed digests.

import { getSodium } from "./sodium.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** BLAKE2b output length used for every hash in this module, in bytes. */
export const HASH_BYTES = 32;

/** IDs and keys on the wire are unpadded base64url. */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

export function utf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export async function toBase64Url(bytes: Uint8Array): Promise<string> {
  const sodium = await getSodium();
  return sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

/**
 * Decodes unpadded base64url and checks the decoded length. Throws a
 * `CryptoFormatError` naming `field` on any other input.
 */
export async function fromBase64Url(
  text: unknown,
  field: string,
  expectedLength?: number,
): Promise<Uint8Array> {
  if (typeof text !== "string" || !BASE64URL_PATTERN.test(text)) {
    throw new CryptoFormatError(`${field} is not base64url`);
  }
  const sodium = await getSodium();
  let bytes: Uint8Array;
  try {
    bytes = sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    throw new CryptoFormatError(`${field} is not base64url`);
  }
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    throw new CryptoFormatError(`${field} must be ${expectedLength} bytes`);
  }
  return bytes;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) {
    length += part.length;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A field in a length-prefixed encoding: text is UTF-8, numbers are uint64 big-endian. */
export type EncodedField = string | number | Uint8Array;

/**
 * Encodes a domain tag and fields so that no two different inputs give the
 * same bytes. Each part is a 4-byte big-endian length followed by its bytes.
 * The tag separates uses, so a signature or associated data made for one
 * purpose never verifies for another.
 */
export function encodeFields(tag: string, fields: readonly EncodedField[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const field of [tag, ...fields]) {
    const bytes = fieldBytes(field);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, bytes.length, false);
    parts.push(length, bytes);
  }
  return concatBytes(parts);
}

function fieldBytes(field: EncodedField): Uint8Array {
  if (typeof field === "string") {
    return utf8(field);
  }
  if (typeof field === "number") {
    if (!Number.isSafeInteger(field) || field < 0) {
      throw new CryptoFormatError("numeric fields must be non-negative safe integers");
    }
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(field), false);
    return bytes;
  }
  return field;
}

export async function blake2b256(message: Uint8Array): Promise<Uint8Array> {
  const sodium = await getSodium();
  return sodium.crypto_generichash(HASH_BYTES, message, null);
}

/** Thrown when an input has the wrong shape: a bad field, length, or version. */
export class CryptoFormatError extends Error {
  override readonly name = "CryptoFormatError";
}

/**
 * Thrown when a check fails: a bad signature, a failed decryption, an event
 * ID that does not match, an expired or spent invite. The message never
 * includes key material or plaintext.
 */
export class CryptoVerifyError extends Error {
  override readonly name = "CryptoVerifyError";
}
