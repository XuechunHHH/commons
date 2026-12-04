// The Merkle root over a snapshot's event IDs.
//
// Leaves are the event IDs, sorted. As in RFC 6962, a leaf hashes as
// H(0x00 | id) and a node as H(0x01 | left | right), so a leaf can never
// pass for a node. A level with an odd count carries its last node up
// unchanged, never paired with itself, so two different ID sets cannot
// share a root without a hash collision. The root of no IDs is H("").
//
// H is BLAKE2b-256, which libsodium computes synchronously, so a tree of a
// hundred thousand IDs costs no awaits.

import { EVENT_ID_PATTERN } from "../ids.js";
import { concatBytes, fromHex, toHex } from "./hash.js";
import type { HashFunction } from "./primitives.js";

const LEAF_TAG = Uint8Array.of(0x00);
const NODE_TAG = Uint8Array.of(0x01);

/** Thrown when a value is not an event ID. */
export class EventIdError extends Error {
  override readonly name = "EventIdError";
}

/** Throws EventIdError unless `id` is an event ID. */
export function assertEventId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !EVENT_ID_PATTERN.test(id)) {
    throw new EventIdError(`not an event ID: ${JSON.stringify(id)}`);
  }
}

/** The IDs sorted, without duplicates. Throws EventIdError on a value that is not an event ID. */
export function sortEventIds(ids: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    assertEventId(id);
    unique.add(id);
  }
  // Hex IDs have one length, so string order is byte order.
  return [...unique].sort();
}

/** The Merkle root, as lowercase hex, over `ids` (sorted and deduplicated first). */
export function merkleRoot(ids: Iterable<string>, hash: HashFunction): string {
  const sorted = sortEventIds(ids);
  if (sorted.length === 0) {
    return toHex(hash.digest(new Uint8Array()));
  }
  let level = sorted.map((id) => hash.digest(concatBytes(LEAF_TAG, fromHex(id))));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let index = 0; index + 1 < level.length; index += 2) {
      next.push(
        hash.digest(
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
