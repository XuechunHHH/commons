// Byte helpers shared by the crypto module: base64url, UTF-8, hashing, the
// typed length-prefixed field encoding used for associated data and signed
// digests, and the module's two error classes.

import { getSodium } from "./sodium.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** BLAKE2b output length used for every hash in this module, in bytes. */
export const HASH_BYTES = 32;

/** IDs and keys on the wire are unpadded base64url. */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/** The type byte in front of each encoded field, so a string never encodes like a number. */
const FIELD_TYPE_STRING = 0x73; // "s"
const FIELD_TYPE_NUMBER = 0x6e; // "n"
const FIELD_TYPE_BYTES = 0x62; // "b"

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

/** A field in the encoding: text is UTF-8, numbers are uint64 big-endian. */
export type EncodedField = string | number | Uint8Array;

/**
 * Encodes a domain tag and fields so that no two different inputs give the
 * same bytes. Each part is a type byte (`s`, `n`, or `b`), a 4-byte
 * big-endian length, and its bytes. The tag is the first part and separates
 * uses, so a signature or associated data made for one purpose never
 * verifies for another.
 */
export function encodeFields(tag: string, fields: readonly EncodedField[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const field of [tag, ...fields]) {
    const [type, bytes] = fieldBytes(field);
    const header = new Uint8Array(5);
    header[0] = type;
    new DataView(header.buffer).setUint32(1, bytes.length, false);
    parts.push(header, bytes);
  }
  return concatBytes(parts);
}

function fieldBytes(field: EncodedField): [number, Uint8Array] {
  if (typeof field === "string") {
    return [FIELD_TYPE_STRING, utf8(field)];
  }
  if (typeof field === "number") {
    if (!Number.isSafeInteger(field) || field < 0) {
      throw new CryptoFormatError("numeric fields must be non-negative safe integers");
    }
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(field), false);
    return [FIELD_TYPE_NUMBER, bytes];
  }
  return [FIELD_TYPE_BYTES, field];
}

export async function blake2b256(message: Uint8Array): Promise<Uint8Array> {
  const sodium = await getSodium();
  return sodium.crypto_generichash(HASH_BYTES, message, null);
}

/** BLAKE2b-256 of a domain tag and fields, base64url. Used for every derived ID. */
export async function hashFieldsToId(
  tag: string,
  fields: readonly EncodedField[],
): Promise<string> {
  return toBase64Url(await blake2b256(encodeFields(tag, fields)));
}

/** Thrown when an input has the wrong shape: a bad field, length, or version. */
export class CryptoFormatError extends Error {
  override readonly name = "CryptoFormatError";
}

/**
 * Thrown when a check fails: a bad signature, a failed decryption, an event
 * ID that does not match, an expired or spent invite, a retracted event. The
 * message never includes key material or plaintext.
 */
export class CryptoVerifyError extends Error {
  override readonly name: string = "CryptoVerifyError";
}

/**
 * Parses JSON that came out of a decryption or a sealed box. Anyone who knows
 * a box public key can seal arbitrary bytes to it, so text that is not UTF-8
 * or not JSON is a failed check, not a crash.
 */
export function parseDecryptedJson(bytes: Uint8Array, what: string): unknown {
  let text: string;
  try {
    text = fromUtf8(bytes);
  } catch {
    throw new CryptoVerifyError(`${what} is not valid JSON`);
  }
  if (jsonDepth(text) > MAX_JSON_DEPTH) {
    throw new CryptoVerifyError(`${what} nests deeper than ${MAX_JSON_DEPTH} levels`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CryptoVerifyError(`${what} is not valid JSON`);
  }
}

/**
 * The deepest nesting decrypted JSON may have. Every record this module
 * reads, and every event (a KeyRotated nests a manifest's invite list, three
 * levels down), is far shallower. Deeper JSON would overflow the stack of a
 * recursive parser or canonicalizer further on, such as LLD-02's event
 * schema, so it is refused before it is parsed.
 */
export const MAX_JSON_DEPTH = 32;

/** The deepest bracket nesting in JSON text, ignoring brackets inside strings. One pass, no recursion. */
export function jsonDepth(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") {
        i++;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth++;
      if (depth > deepest) {
        deepest = depth;
      }
    } else if (char === "}" || char === "]") {
      depth--;
    }
  }
  return deepest;
}
