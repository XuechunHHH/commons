// A storage plugin in a local folder: `<root>/<prefix>/<name>`. Keys are
// checked before any path is built, so a key can never reach outside root.

import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  assertStoragePrefix,
  parseStorageKey,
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
    async get(key) {
      try {
        return new Uint8Array(await readFile(path(key).file));
      } catch (error) {
        if (isMissing(error)) {
          return undefined;
        }
        throw error;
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
      await rm(path(key).file, { force: true });
    },
  };
}
