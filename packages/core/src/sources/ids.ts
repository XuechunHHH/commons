// A source item's ID, and the references agents cite it by (LLD-10).
//
// The ID is derived from the project, the system, and the item's ID in that
// system, not taken from the first event about it. So two teammates who
// import the same issue name the same node, and a decision based on
// `github:owner/repo#123` points at it before or after the import arrives.

import { blake2b256, encodeFields } from "../crypto/bytes.js";
import { MAX_EXTERNAL_ID_LENGTH, SOURCE_SYSTEMS, type SourceSystem } from "../events.js";

// The domain tag of the hash, so no other derived ID can equal a source item's.
const SOURCE_ENTITY_TAG = "commons/source-item/v1";

/**
 * A source item's entity ID: BLAKE2b-256 of the project, system, and
 * external ID, as 64 lowercase hex digits (the entity ID format). The same
 * on every peer, whoever imports the item.
 */
export async function sourceEntityId(
  project: string,
  system: SourceSystem,
  externalId: string,
): Promise<string> {
  const digest = await blake2b256(encodeFields(SOURCE_ENTITY_TAG, [project, system, externalId]));
  let hex = "";
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** A reference to a source item, as agents cite it: `github:owner/repo#123` or `notion:<page id>`. */
export type SourceRef = { system: SourceSystem; externalId: string };

// "github:" or "notion:", then an external ID with no space or control character.
const SOURCE_REF_PATTERN = new RegExp(
  `^(${SOURCE_SYSTEMS.join("|")}):([^\\s\\p{Cc}]{1,${MAX_EXTERNAL_ID_LENGTH}})$`,
  "u",
);

/** The system and external ID a reference names, or null if `text` is not one. */
export function parseSourceRef(text: string): SourceRef | null {
  const match = SOURCE_REF_PATTERN.exec(text);
  if (match === null) {
    return null;
  }
  return { system: match[1] as SourceSystem, externalId: match[2] as string };
}

/** The reference agents cite an item by, such as `github:owner/repo#123`. */
export function formatSourceRef(ref: SourceRef): string {
  return `${ref.system}:${ref.externalId}`;
}
