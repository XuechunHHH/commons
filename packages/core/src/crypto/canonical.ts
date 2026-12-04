// Canonical bytes for the plain objects this module signs, hashes, or
// encrypts. The encoding is LLD-02's canonical JSON, so events and crypto
// records share one canonical form.

import { canonicalJson } from "../canonical.js";
import { utf8 } from "./bytes.js";

export function canonicalBytes(value: unknown): Uint8Array {
  return utf8(canonicalJson(value));
}
