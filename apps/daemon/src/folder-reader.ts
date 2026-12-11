// Reads a local markdown folder for the folder connector (LLD-10). It only
// reads: it opens nothing for writing, and changes nothing in the folder.
// It walks the folder from its real path, skips dot-folders and
// node_modules, and never follows a symlink out of the folder: a link to a
// folder is never followed, and a link to a file is read only when the file
// is inside the folder. Each file is opened without following a final
// symlink and must be the same file the walk saw, so a file swapped for a
// link between the walk and the read is refused. What it returns names each
// file by its path inside the folder, never by an absolute path.

import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  type FolderFile,
  isFolderDoc,
  isFolderPath,
  isSkippedFolder,
  MAX_IMPORT_DOC_BYTES,
  MAX_IMPORT_DOCS,
} from "@commons/core/sources";

/** The deepest a walk goes below the folder. */
export const MAX_FOLDER_DEPTH = 32;

/** The most directory entries a walk looks at, so a huge tree costs a bounded time. */
export const MAX_FOLDER_ENTRIES = 50_000;

/** What a read found, and what it left out, counted. */
export type FolderRead = {
  /** The folder's own modified time, in epoch milliseconds. */
  modifiedAt: number;
  /** At most MAX_IMPORT_DOCS files, sorted by path. */
  files: FolderFile[];
  /** Markdown files past MAX_IMPORT_DOCS. */
  tooMany: number;
  /** Files larger than MAX_IMPORT_DOC_BYTES. */
  tooLarge: number;
  /** Symlinks not followed: to a folder, or to anything outside the folder. */
  links: number;
  /** Whether the walk stopped at MAX_FOLDER_ENTRIES or MAX_FOLDER_DEPTH. */
  truncated: boolean;
};

/** Thrown when the path is not a folder this process can read. The message names no path. */
export class FolderReadError extends Error {
  override readonly name = "FolderReadError";
}

// A file the walk found: where it is read from, and which file that is.
type Found = { path: string; real: string; dev: number; ino: number };

function inside(root: string, real: string): boolean {
  return real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Reads the markdown files of the folder at `folder` (an absolute path). */
export async function readFolder(folder: string): Promise<FolderRead> {
  let root: string;
  let modifiedAt: number;
  try {
    root = await realpath(folder);
    const info = await stat(root);
    if (!info.isDirectory()) {
      throw new FolderReadError("That is not a folder.");
    }
    modifiedAt = info.mtimeMs;
  } catch (error) {
    if (error instanceof FolderReadError) {
      throw error;
    }
    throw new FolderReadError("That folder does not exist, or this user cannot read it.");
  }
  const found: Found[] = [];
  let links = 0;
  let entries = 0;
  let truncated = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: string[];
    try {
      // A folder swapped for a symlink since its lstat is not walked.
      if (!inside(root, await realpath(dir))) {
        return;
      }
      names = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      entries += 1;
      if (entries > MAX_FOLDER_ENTRIES) {
        truncated = true;
        return;
      }
      const full = join(dir, name);
      let info: Stats;
      try {
        info = await lstat(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        if (isSkippedFolder(name)) {
          continue;
        }
        if (depth >= MAX_FOLDER_DEPTH) {
          truncated = true;
          continue;
        }
        await walk(full, depth + 1);
      } else if (info.isSymbolicLink()) {
        if (!isFolderDoc(name)) {
          continue;
        }
        // Read only a link to a regular file inside the folder, at a path
        // the walk would read itself: not hidden, not in a dot-folder or
        // node_modules, and markdown. So `notes.md -> .env` is not read.
        try {
          const real = await realpath(full);
          const target = await lstat(real);
          if (
            inside(root, real) &&
            target.isFile() &&
            isFolderPath(relative(root, real).split(sep).join("/"))
          ) {
            found.push({ path: full, real, dev: target.dev, ino: target.ino });
          } else {
            links += 1;
          }
        } catch {
          links += 1;
        }
      } else if (info.isFile() && isFolderDoc(name)) {
        found.push({ path: full, real: full, dev: info.dev, ino: info.ino });
      }
    }
  };
  await walk(root, 0);
  // A link to a file the walk also found by its own path is read once.
  const seen = new Set<string>();
  const unique = found
    .map((file) => ({ ...file, relative: relative(root, file.path).split(sep).join("/") }))
    .sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))
    .filter((file) => {
      const key = `${file.dev}:${file.ino}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  const files: FolderFile[] = [];
  let tooLarge = 0;
  for (const file of unique.slice(0, MAX_IMPORT_DOCS)) {
    const read = await readOne(root, file);
    if (read === "too-large") {
      tooLarge += 1;
    } else if (read !== null) {
      files.push({ path: file.relative, text: read.text, modifiedAt: read.modifiedAt });
    }
  }
  return {
    modifiedAt,
    files,
    tooMany: Math.max(0, unique.length - MAX_IMPORT_DOCS),
    tooLarge,
    links,
    truncated,
  };
}

// Opens the file read-only without following a final symlink, and reads it
// only when it is the regular file the walk saw and no larger than
// MAX_IMPORT_DOC_BYTES.
async function readOne(
  root: string,
  file: Found,
): Promise<{ text: string; modifiedAt: number } | "too-large" | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file.real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    // A hard link may name a file outside the folder, so a file with more
    // than one name is not read. And the path must still resolve inside.
    if (
      !info.isFile() ||
      info.dev !== file.dev ||
      info.ino !== file.ino ||
      info.nlink > 1 ||
      !inside(root, await realpath(file.real))
    ) {
      return null;
    }
    if (info.size > MAX_IMPORT_DOC_BYTES) {
      return "too-large";
    }
    const buffer = Buffer.alloc(MAX_IMPORT_DOC_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    // It grew since the stat.
    if (length > MAX_IMPORT_DOC_BYTES) {
      return "too-large";
    }
    return {
      text: new TextDecoder().decode(buffer.subarray(0, length)),
      modifiedAt: info.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
