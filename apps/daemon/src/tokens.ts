// Random tokens for local listeners, and comparing them.

import { randomBytes, timingSafeEqual } from "node:crypto";

/** The size of every local token, in bytes. */
export const TOKEN_BYTES = 32;

/** A fresh random token, as base64url. */
export function randomToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** Compares two secrets in constant time. */
export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
