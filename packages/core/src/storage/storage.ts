// The interface every snapshot storage plugin implements, and the keys it
// accepts. A plugin stores opaque bytes under short keys. It never sees
// readable project data: envelopes and key records arrive already encrypted
// (LLD-05), and manifests and ID lists hold only hashes.

import { MAX_EVENT_BYTES } from "../crypto/index.js";

/**
 * What a storage plugin does. One storage holds one project.
 *
 * - `put` writes `bytes` under `key`, replacing any earlier value. A plugin
 *   must make the write all or nothing: a reader sees the old bytes or the
 *   new ones, never part of either.
 * - `get` returns the bytes, or `undefined` if nothing is stored there. It
 *   throws StorageSizeError, before reading the bytes into memory where the
 *   plugin can, if the value is longer than `readLimit(key, options)`: the
 *   prefix's cap in STORAGE_MAX_BYTES, or `options.maxBytes` if smaller.
 *   Storage is untrusted, so a huge object must not exhaust memory.
 * - `list` returns every key under `prefix` (one of `STORAGE_PREFIXES`),
 *   sorted.
 * - `delete` removes a key, and does nothing if it is absent. Only key
 *   records (`keys/`) can be deleted, which is how retraction works; any
 *   other key throws StorageKeyError, so a bug can never drop history.
 */
export type SnapshotStorage = {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string, options?: GetOptions): Promise<Uint8Array | undefined>;
  list(prefix: StoragePrefix): Promise<string[]>;
  delete(key: string): Promise<void>;
};

/** Options for `get`. */
export type GetOptions = {
  /** The most bytes the caller accepts, if fewer than the prefix's cap. */
  maxBytes?: number;
};

/**
 * The key prefixes. `envelopes/<eventId>` and `keys/<eventId>` hold an
 * event's envelope and key record, `retracted/<eventId>` a tombstone that
 * stops a retracted event's key record from being stored again,
 * `manifests/<hash>` a snapshot manifest,
 * `ids/<root>` the sorted event IDs a Merkle root covers, and
 * `heads/<device>` the hash of a device's latest manifest.
 */
export const STORAGE_PREFIXES = [
  "envelopes/",
  "keys/",
  "retracted/",
  "manifests/",
  "ids/",
  "heads/",
] as const;

/** One of the key prefixes. */
export type StoragePrefix = (typeof STORAGE_PREFIXES)[number];

/**
 * The name after the prefix: 1 to 128 letters, digits, `_`, or `-`. No dot
 * or slash, so a key can never name a parent folder or a nested path.
 */
export const STORAGE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// An envelope holds at most MAX_EVENT_BYTES of plaintext (LLD-05), as
// base64url ciphertext inside JSON: 4/3 of the bytes plus room for the fields.
// The AEAD tag, which LLD-05 adds to the ciphertext.
const AEAD_TAG_SLACK = 16;
const ENVELOPE_MAX_BYTES = Math.ceil(((MAX_EVENT_BYTES + AEAD_TAG_SLACK) * 4) / 3) + 4_096;

/**
 * The longest value each prefix may hold. A head is a 64-digit hash; a
 * manifest and a key record are small JSON objects; an ID list holds up to
 * about a million event IDs.
 */
export const STORAGE_MAX_BYTES: Readonly<Record<StoragePrefix, number>> = {
  "envelopes/": ENVELOPE_MAX_BYTES,
  "keys/": 4_096,
  "retracted/": 64,
  "manifests/": 8_192,
  "ids/": 64 * 1024 * 1024,
  "heads/": 64,
};

/** Thrown by `get` when a stored value is longer than the read limit. */
export class StorageSizeError extends Error {
  override readonly name = "StorageSizeError";
}

/** The most bytes `get` may return for `key`: the prefix's cap, or `options.maxBytes` if smaller. */
export function readLimit(key: string, options: GetOptions = {}): number {
  const cap = STORAGE_MAX_BYTES[parseStorageKey(key).prefix];
  const { maxBytes } = options;
  if (maxBytes === undefined) {
    return cap;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a whole number from 0");
  }
  return Math.min(cap, maxBytes);
}

/** Throws StorageSizeError if `length` is over `limit`. */
export function checkSize(key: string, length: number, limit: number): void {
  if (length > limit) {
    throw new StorageSizeError(`${key} holds ${length} bytes, more than the limit of ${limit}`);
  }
}

/** The one prefix whose keys can be deleted. */
export const DELETABLE_PREFIX = "keys/" satisfies StoragePrefix;

/** Parses a key for `delete`: throws StorageKeyError unless it is a key record's. */
export function parseDeletableKey(key: string): ParsedKey {
  const parsed = parseStorageKey(key);
  if (parsed.prefix !== DELETABLE_PREFIX) {
    throw new StorageKeyError(`only key records can be deleted, not ${JSON.stringify(key)}`);
  }
  return parsed;
}

/** Thrown when a key or prefix is not one the storage accepts. */
export class StorageKeyError extends Error {
  override readonly name = "StorageKeyError";
}

/** A key split into its prefix and name. */
export type ParsedKey = { prefix: StoragePrefix; name: string };

/** Splits a key into prefix and name, or throws StorageKeyError. */
export function parseStorageKey(key: string): ParsedKey {
  for (const prefix of STORAGE_PREFIXES) {
    if (key.startsWith(prefix)) {
      const name = key.slice(prefix.length);
      if (STORAGE_NAME_PATTERN.test(name)) {
        return { prefix, name };
      }
      break;
    }
  }
  throw new StorageKeyError(`not a storage key: ${JSON.stringify(key)}`);
}

/** Throws StorageKeyError unless `prefix` is one of `STORAGE_PREFIXES`. */
export function assertStoragePrefix(prefix: string): asserts prefix is StoragePrefix {
  if (!(STORAGE_PREFIXES as readonly string[]).includes(prefix)) {
    throw new StorageKeyError(`not a storage prefix: ${JSON.stringify(prefix)}`);
  }
}

/** The key of an event's envelope. */
export const envelopeKey = (eventId: string): string => storageKey("envelopes/", eventId);

/** The key of an event's key record. */
export const keyRecordKey = (eventId: string): string => storageKey("keys/", eventId);

/** The key of a retracted event's tombstone. */
export const tombstoneKey = (eventId: string): string => storageKey("retracted/", eventId);

/** The key of a manifest, by its hash. */
export const manifestKey = (hash: string): string => storageKey("manifests/", hash);

/** The key of the ID list a Merkle root covers. */
export const idsKey = (root: string): string => storageKey("ids/", root);

/** The key of a device's head pointer. */
export const headKey = (device: string): string => storageKey("heads/", device);

function storageKey(prefix: StoragePrefix, name: string): string {
  const key = prefix + name;
  parseStorageKey(key);
  return key;
}

/**
 * Writes `bytes` under `key` unless something is already there, and returns
 * whether it wrote. Content-addressed keys use it, so the same bytes are
 * stored once.
 */
export async function putOnce(
  storage: SnapshotStorage,
  key: string,
  bytes: Uint8Array,
): Promise<boolean> {
  if ((await storage.get(key)) !== undefined) {
    return false;
  }
  await storage.put(key, bytes);
  return true;
}
