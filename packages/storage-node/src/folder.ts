// A storage plugin in a local folder: `<root>/<prefix>/<name>`. Keys are
// checked before any path is built, so a key can never reach outside root.

import { randomUUID } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  assertStoragePrefix,
  checkSize,
  parseDeletableKey,
  parseStorageKey,
  readLimit,
  type SnapshotStorage,
  STORAGE_NAME_PATTERN,
  type StoragePrefix,
} from "@commons/core/storage";

// Snapshot files are only readable by their owner, like `~/.commons/keys.json`.
const FILE_MODE = 0o600;
const FOLDER_MODE = 0o700;

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/**
 * A storage in the folder `root`, which is created if missing. A write goes
 * to a temporary file, is flushed to disk, and is then renamed into place,
 * so a reader or a crash never leaves half a file under a key.
 */
export function folderStorage(root: string): SnapshotStorage {
  const folder = (prefix: StoragePrefix) => join(root, prefix.slice(0, -1));
  const path = (key: string) => {
    const { prefix, name } = parseStorageKey(key);
    return { dir: folder(prefix), file: join(folder(prefix), name), name };
  };
  return {
    async put(key, bytes) {
      const { dir, file, name } = path(key);
      await mkdir(dir, { recursive: true, mode: FOLDER_MODE });
      // A leading dot keeps the temporary name out of `list`.
      const temporary = join(dir, `.${name}.${randomUUID()}.tmp`);
      try {
        const handle = await open(temporary, "wx", FILE_MODE);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    },
    async get(key, options) {
      const limit = readLimit(key, options);
      let handle: FileHandle;
      try {
        handle = await open(path(key).file, "r");
      } catch (error) {
        if (isMissing(error)) {
          return undefined;
        }
        throw error;
      }
      try {
        // The size is checked before the bytes are read, and the read stops
        // one byte past it, so a file that grew in between is caught.
        const { size } = await handle.stat();
        checkSize(key, size, limit);
        const buffer = new Uint8Array(size + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0) {
            break;
          }
          length += bytesRead;
        }
        if (length > size) {
          throw new Error(`${key} grew while it was read`);
        }
        return buffer.slice(0, length);
      } finally {
        await handle.close();
      }
    },
    async list(prefix) {
      assertStoragePrefix(prefix);
      try {
        const entries = await readdir(folder(prefix), { withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile() && STORAGE_NAME_PATTERN.test(entry.name))
          .map((entry) => prefix + entry.name)
          .sort();
      } catch (error) {
        if (isMissing(error)) {
          return [];
        }
        throw error;
      }
    },
    async delete(key) {
      parseDeletableKey(key);
      await rm(path(key).file, { force: true });
    },
  };
}
