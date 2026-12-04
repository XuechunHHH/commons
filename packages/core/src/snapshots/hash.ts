// The hash function snapshots name in each manifest, and byte helpers: hex
// encoding and concatenation. BLAKE2b-256 comes from LLD-05's crypto
// primitives, so libsodium is loaded in one place.

import { cryptoPrimitives } from "../crypto/index.js";

/** The names of the hash functions a manifest may name. Only BLAKE2b-256 today. */
export const HASH_NAMES = ["blake2b-256"] as const;

/** A hash function's name, as stored in each manifest. */
export type HashName = (typeof HASH_NAMES)[number];

/** A loaded hash function. `digest` is synchronous, so a Merkle tree costs no awaits. */
export type HashFunction = {
  readonly name: HashName;
  digest(bytes: Uint8Array): Uint8Array;
};

/** Loads libsodium once (through crypto) and returns BLAKE2b-256. */
export async function snapshotHash(): Promise<HashFunction> {
  const primitives = await cryptoPrimitives();
  return { name: "blake2b-256", digest: primitives.blake2b256 };
}

/** Bytes as lowercase hex. */
export function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

const HEX_PATTERN = /^(?:[0-9a-f]{2})*$/;

/** Lowercase hex as bytes. Throws on anything else. */
export function fromHex(hex: string): Uint8Array {
  if (!HEX_PATTERN.test(hex)) {
    throw new TypeError("not lowercase hex");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** The concatenation of byte arrays. */
export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
