// SHA-256 through Web Crypto, which Node.js and every browser provide as
// globalThis.crypto.subtle. No Node.js module is involved.

const UTF8 = new TextEncoder();

/** The SHA-256 digest of a string's UTF-8 bytes, as lowercase hex. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", UTF8.encode(text));
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
