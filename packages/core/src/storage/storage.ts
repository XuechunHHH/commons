// The interface every snapshot storage plugin implements, and the keys it
// accepts. A plugin stores opaque bytes under short keys. It never sees
// readable project data: envelopes and key records arrive already encrypted
// (LLD-05), and manifests and ID lists hold only hashes.

/**
 * What a storage plugin does. One storage holds one project.
 *
 * - `put` writes `bytes` under `key`, replacing any earlier value. A plugin
 *   must make the write all or nothing: a reader sees the old bytes or the
 *   new ones, never part of either.
 * - `get` returns the bytes, or `undefined` if nothing is stored there.
 * - `list` returns every key under `prefix` (one of `STORAGE_PREFIXES`),
 *   sorted.
 * - `delete` removes a key, and does nothing if it is absent. Only key
 *   records are deleted, which is how retraction works.
 */
export type SnapshotStorage = {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
  list(prefix: StoragePrefix): Promise<string[]>;
  delete(key: string): Promise<void>;
};

/**
 * The key prefixes. `envelopes/<eventId>` and `keys/<eventId>` hold an
 * event's envelope and key record, `manifests/<hash>` a snapshot manifest,
 * `ids/<root>` the sorted event IDs a Merkle root covers, and
 * `heads/<device>` the hash of a device's latest manifest.
 */
export const STORAGE_PREFIXES = ["envelopes/", "keys/", "manifests/", "ids/", "heads/"] as const;

/** One of the key prefixes. */
export type StoragePrefix = (typeof STORAGE_PREFIXES)[number];

/**
 * The name after the prefix: 1 to 128 letters, digits, `_`, or `-`. No dot
 * or slash, so a key can never name a parent folder or a nested path.
 */
export const STORAGE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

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
