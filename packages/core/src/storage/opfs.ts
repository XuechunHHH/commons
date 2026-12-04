// A storage plugin on the browser's origin private file system (OPFS). Each
// prefix is a folder under the given directory, and each key a file in it.
//
// The types below are the part of FileSystemDirectoryHandle the plugin uses,
// written structurally so core's build needs no DOM types. The web app passes
// a folder under `await navigator.storage.getDirectory()`.

import {
  assertStoragePrefix,
  checkSize,
  parseDeletableKey,
  parseStorageKey,
  readLimit,
  type SnapshotStorage,
  STORAGE_NAME_PATTERN,
  type StoragePrefix,
} from "./storage.js";

/** The part of a FileSystemWritableFileStream the plugin uses. */
export type OpfsWritable = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

/** The part of a FileSystemFileHandle the plugin uses. */
export type OpfsFileHandle = {
  getFile(): Promise<{ readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable(): Promise<OpfsWritable>;
};

/** The part of a FileSystemDirectoryHandle the plugin uses. */
export type OpfsDirectoryHandle = {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterable<[string, { readonly kind: "file" | "directory" }]>;
};

// The DOMException name OPFS uses for a missing file or folder.
const NOT_FOUND = "NotFoundError";

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === NOT_FOUND;
}

// The folder name for a prefix: the prefix without its slash.
const folderName = (prefix: StoragePrefix): string => prefix.slice(0, -1);

/**
 * A storage on an OPFS directory. A write goes through `createWritable`,
 * which the browser commits on `close`, so a reader never sees half a file.
 */
export function opfsStorage(root: OpfsDirectoryHandle): SnapshotStorage {
  // The prefix's folder, or undefined if nothing was ever written there.
  const folder = async (prefix: StoragePrefix) => {
    try {
      return await root.getDirectoryHandle(folderName(prefix));
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  };
  return {
    async put(key, bytes) {
      const { prefix, name } = parseStorageKey(key);
      const directory = await root.getDirectoryHandle(folderName(prefix), { create: true });
      const file = await directory.getFileHandle(name, { create: true });
      const writable = await file.createWritable();
      try {
        await writable.write(bytes);
      } catch (error) {
        // Keep the write's error, not one from the cleanup.
        await writable.abort().catch(() => undefined);
        throw error;
      }
      await writable.close();
    },
    async get(key, options) {
      const limit = readLimit(key, options);
      const { prefix, name } = parseStorageKey(key);
      const directory = await folder(prefix);
      if (directory === undefined) {
        return undefined;
      }
      try {
        const file = await (await directory.getFileHandle(name)).getFile();
        // The size is known before the bytes are read.
        checkSize(key, file.size, limit);
        const bytes = new Uint8Array(await file.arrayBuffer());
        checkSize(key, bytes.length, limit);
        return bytes;
      } catch (error) {
        if (isNotFound(error)) {
          return undefined;
        }
        throw error;
      }
    },
    async list(prefix) {
      assertStoragePrefix(prefix);
      const directory = await folder(prefix);
      if (directory === undefined) {
        return [];
      }
      const keys: string[] = [];
      for await (const [name, entry] of directory.entries()) {
        // Skip anything this plugin would not have written, such as a
        // browser's temporary swap file or a folder.
        if (entry.kind === "file" && STORAGE_NAME_PATTERN.test(name)) {
          keys.push(prefix + name);
        }
      }
      return keys.sort();
    },
    async delete(key) {
      const { prefix, name } = parseDeletableKey(key);
      const directory = await folder(prefix);
      if (directory === undefined) {
        return;
      }
      try {
        await directory.removeEntry(name);
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    },
  };
}
