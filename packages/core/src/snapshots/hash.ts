// The hash function snapshots use, passed in as a parameter. LLD-06 names
// BLAKE2b, which comes from libsodium with LLD-05. Until then the default is
// SHA-256 through Web Crypto, and every manifest records which one it used,
// so a reader never checks a manifest with the wrong function.

/** A hash function: a name stored in each manifest, and its digest. */
export type HashFunction = {
  /** Stored in each manifest, such as `sha-256`. */
  readonly name: string;
  /** The digest of `bytes`. Must be 32 bytes, so hashes fit the 64-hex-digit keys. */
  digest(bytes: Uint8Array): Promise<Uint8Array>;
};

/** The length of every digest, in bytes. */
export const DIGEST_LENGTH = 32;

/** SHA-256 through Web Crypto, which Node.js and every browser provide. */
export const SHA256: HashFunction = {
  name: "sha-256",
  async digest(bytes) {
    // Copy into a fresh ArrayBuffer: Web Crypto takes no SharedArrayBuffer.
    return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes.slice()));
  },
};

/** Thrown when a hash function returns a digest of the wrong length. */
export class DigestLengthError extends Error {
  override readonly name = "DigestLengthError";
}

/** The digest of `bytes`, checked to be DIGEST_LENGTH bytes. */
export async function digest(hash: HashFunction, bytes: Uint8Array): Promise<Uint8Array> {
  const result = await hash.digest(bytes);
  if (result.length !== DIGEST_LENGTH) {
    throw new DigestLengthError(`${hash.name} returned ${result.length} bytes`);
  }
  return result;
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
