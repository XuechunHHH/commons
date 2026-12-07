// Bucket hashes: how a device and the relay find out, with a few hashes,
// which events one of them lacks.
//
// LLD-04 groups events by (author, hour). The relay cannot see an event's
// hour, because the clock is inside the ciphertext, and putting the hour in
// plain text would tell the relay when each member worked (tenet 4). So a
// bucket is (author, first hex digit of the event ID) instead: both sides
// can compute it from the envelope alone, it reveals nothing about time,
// and event IDs are SHA-256, so the 16 buckets of an author fill evenly.

import { compareCodeUnits } from "../canonical.js";
import { blake2b256, encodeFields, toBase64Url } from "../crypto/bytes.js";
import { EVENT_ID_PATTERN, MEMBER_ID_PATTERN } from "../ids.js";

/** How many hex digits of the event ID name its bucket. 1 gives 16 buckets per author. */
export const BUCKET_ID_DIGITS = 1;

/** Buckets each author can fill: one per possible hex prefix. */
export const BUCKETS_PER_AUTHOR = 16 ** BUCKET_ID_DIGITS;

/** Separates the author from the event ID prefix. Member IDs never hold a dot. */
const BUCKET_SEPARATOR = ".";

const BUCKET_HASH_TAG = "commons/sync-bucket/v1";

/** A bucket name: `<author>.<hex digit>`. */
export const BUCKET_PATTERN = new RegExp(
  `^${MEMBER_ID_PATTERN.source.slice(1, -1)}\\${BUCKET_SEPARATOR}[0-9a-f]{${BUCKET_ID_DIGITS}}$`,
);

/** The bucket an event belongs to. */
export function bucketOf(author: string, eventId: string): string {
  if (!MEMBER_ID_PATTERN.test(author) || !EVENT_ID_PATTERN.test(eventId)) {
    throw new TypeError("bucketOf needs a member ID and an event ID");
  }
  return `${author}${BUCKET_SEPARATOR}${eventId.slice(0, BUCKET_ID_DIGITS)}`;
}

/** BLAKE2b-256 over a domain tag and the bucket's sorted event IDs, base64url. */
export async function bucketHash(eventIds: Iterable<string>): Promise<string> {
  const sorted = [...eventIds].sort(compareCodeUnits);
  return toBase64Url(await blake2b256(encodeFields(BUCKET_HASH_TAG, sorted)));
}

/**
 * Event IDs grouped by bucket, with each bucket's hash cached until the
 * bucket changes. The relay and every device keep one per project.
 */
export class BucketIndex {
  readonly #buckets = new Map<string, Set<string>>();
  readonly #hashes = new Map<string, string>();
  readonly #all = new Set<string>();

  /** Adds an event. Returns false if it was already there. */
  add(author: string, eventId: string): boolean {
    const bucket = bucketOf(author, eventId);
    let ids = this.#buckets.get(bucket);
    if (ids === undefined) {
      ids = new Set();
      this.#buckets.set(bucket, ids);
    }
    if (ids.has(eventId)) {
      return false;
    }
    ids.add(eventId);
    this.#all.add(eventId);
    this.#hashes.delete(bucket);
    return true;
  }

  /** Removes an event. Returns false if it was not there. */
  remove(author: string, eventId: string): boolean {
    const bucket = bucketOf(author, eventId);
    const ids = this.#buckets.get(bucket);
    if (ids === undefined || !ids.delete(eventId)) {
      return false;
    }
    if (ids.size === 0) {
      this.#buckets.delete(bucket);
    }
    this.#all.delete(eventId);
    this.#hashes.delete(bucket);
    return true;
  }

  /** Whether `bucket` holds `eventId`. */
  hasIn(bucket: string, eventId: string): boolean {
    return this.#buckets.get(bucket)?.has(eventId) ?? false;
  }

  /** Whether any bucket holds `eventId`. */
  hasId(eventId: string): boolean {
    return this.#all.has(eventId);
  }

  has(author: string, eventId: string): boolean {
    return this.#buckets.get(bucketOf(author, eventId))?.has(eventId) ?? false;
  }

  get size(): number {
    return this.#all.size;
  }

  /** The event IDs in one bucket, sorted. */
  ids(bucket: string): string[] {
    return [...(this.#buckets.get(bucket) ?? [])].sort(compareCodeUnits);
  }

  /** Every non-empty bucket and its hash. */
  async hashes(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const bucket of [...this.#buckets.keys()].sort(compareCodeUnits)) {
      out[bucket] = await this.hashOf(bucket);
    }
    return out;
  }

  async hashOf(bucket: string): Promise<string> {
    const cached = this.#hashes.get(bucket);
    if (cached !== undefined) {
      return cached;
    }
    const hash = await bucketHash(this.#buckets.get(bucket) ?? []);
    this.#hashes.set(bucket, hash);
    return hash;
  }
}

/**
 * The buckets whose hashes differ between two summaries, including buckets
 * only one side has. Sorted.
 */
export function differingBuckets(
  mine: Readonly<Record<string, string>>,
  theirs: Readonly<Record<string, string>>,
): string[] {
  const names = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
  return [...names].filter((name) => mine[name] !== theirs[name]).sort(compareCodeUnits);
}
