// A small canonical JSON encoder for the plain objects this module signs or
// encrypts (relay manifests, invite bundles, recovery kits, sealed rotation
// keys). Object keys are sorted by UTF-16 code unit, there is no whitespace,
// and only JSON values are allowed. LLD-02 owns the canonical JSON for
// events; the two are to be unified once LLD-02 lands.

import { CryptoFormatError, utf8 } from "./bytes.js";

export type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue };

export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new CryptoFormatError("canonical JSON allows only finite numbers");
      }
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new CryptoFormatError("canonical JSON allows only plain objects");
      }
      const entries = Object.entries(value as Record<string, unknown>);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const body = entries.map(([key, item]) => {
        if (item === undefined) {
          throw new CryptoFormatError(`canonical JSON field ${key} is undefined`);
        }
        return `${JSON.stringify(key)}:${canonicalJson(item)}`;
      });
      return `{${body.join(",")}}`;
    }
    default:
      throw new CryptoFormatError(`canonical JSON does not allow ${typeof value}`);
  }
}

export function canonicalBytes(value: unknown): Uint8Array {
  return utf8(canonicalJson(value));
}
