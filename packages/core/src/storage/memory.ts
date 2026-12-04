// A storage plugin that keeps everything in memory. The time slider uses it
// for scratch work, and tests use it as the reference plugin.

import {
  assertStoragePrefix,
  checkSize,
  parseDeletableKey,
  parseStorageKey,
  readLimit,
  type SnapshotStorage,
  type StoragePrefix,
} from "./storage.js";

/** A new, empty in-memory storage. Values are copied in and out. */
export function memoryStorage(): SnapshotStorage {
  const values = new Map<string, Uint8Array>();
  return {
    async put(key, bytes) {
      parseStorageKey(key);
      values.set(key, bytes.slice());
    },
    async get(key, options) {
      const limit = readLimit(key, options);
      const value = values.get(key);
      if (value !== undefined) {
        checkSize(key, value.length, limit);
      }
      return value?.slice();
    },
    async list(prefix: StoragePrefix) {
      assertStoragePrefix(prefix);
      return [...values.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    async delete(key) {
      parseDeletableKey(key);
      values.delete(key);
    },
  };
}
