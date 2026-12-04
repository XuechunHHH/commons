// The Merkle root over a snapshot's event IDs.
//
// Leaves are the event IDs, sorted. As in RFC 6962, a leaf hashes as
// H(0x00 | id) and a node as H(0x01 | left | right), so a leaf can never
// pass for a node. A level with an odd count carries its last node up
// unchanged, never paired with itself, so two different ID sets cannot
// share a root without a hash collision. The root of no IDs is H("").

import { EVENT_ID_PATTERN } from "../ids.js";
import { concatBytes, digest, fromHex, type HashFunction, toHex } from "./hash.js";

const LEAF_TAG = Uint8Array.of(0x00);
const NODE_TAG = Uint8Array.of(0x01);

/** Thrown when a value is not an event ID. */
export class EventIdError extends Error {
  override readonly name = "EventIdError";
}

/** The IDs sorted, without duplicates. Throws EventIdError on a value that is not an event ID. */
export function sortEventIds(ids: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || !EVENT_ID_PATTERN.test(id)) {
      throw new EventIdError(`not an event ID: ${JSON.stringify(id)}`);
    }
    unique.add(id);
  }
  // Hex IDs have one length, so string order is byte order.
  return [...unique].sort();
}

/** The Merkle root, as lowercase hex, over `ids` (sorted and deduplicated first). */
export async function merkleRoot(ids: Iterable<string>, hash: HashFunction): Promise<string> {
  const sorted = sortEventIds(ids);
  if (sorted.length === 0) {
    return toHex(await digest(hash, new Uint8Array()));
  }
  let level: Uint8Array[] = [];
  for (const id of sorted) {
    level.push(await digest(hash, concatBytes(LEAF_TAG, fromHex(id))));
  }
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let index = 0; index + 1 < level.length; index += 2) {
      next.push(
        await digest(
          hash,
          concatBytes(NODE_TAG, level[index] as Uint8Array, level[index + 1] as Uint8Array),
        ),
      );
    }
    if (level.length % 2 === 1) {
      next.push(level[level.length - 1] as Uint8Array);
    }
    level = next;
  }
  return toHex(level[0] as Uint8Array);
}
