// The folder connector (LLD-10): a local markdown folder, such as `docs/`,
// `adr/`, or a notes vault, as source items. The daemon walks the folder and
// reads the files; this module is pure, so the mapping and its limits are the
// same for every caller and the tests run it on plain data. It never sees an
// absolute path: each file comes in by its path inside the folder, and the
// folder by its label, so no event names where the folder is on a disk.

import {
  MAX_EXTERNAL_ID_LENGTH,
  MAX_SOURCE_LINKS,
  type SourceItemType,
  type SourceSystem,
} from "../events.js";
import { findSecret } from "../tools/secrets.js";
import { MAX_IMPORT_DOCS } from "./budgets.js";
import {
  type ImportReport,
  type ImportSink,
  ImportStoppedError,
  SourceImport,
} from "./importer.js";
import type { SourceItemBody } from "./item.js";

/** The system folder items come from. */
export const FOLDER_SYSTEM = "folder" satisfies SourceSystem;

/** The one item type a folder has: its files and the folder itself are docs. */
export const FOLDER_ITEM_TYPE = "doc" satisfies SourceItemType;

/** The longest folder label. */
export const MAX_FOLDER_LABEL_LENGTH = 64;

/** The folder names an import never walks into, besides every name that starts with a dot. */
export const SKIPPED_FOLDER_NAMES: readonly string[] = ["node_modules"];

// A label: no space, control or format character, slash, backslash, or
// percent sign, so `folder:<label>/<path>` reads back as one item.
const LABEL_PATTERN = new RegExp(`^[^\\s\\p{Cc}\\p{Cf}/\\\\%]{1,${MAX_FOLDER_LABEL_LENGTH}}$`, "u");

/** Whether `label` can name a folder: one word, not "." or "..", and not hidden. */
export function isFolderLabel(label: string): boolean {
  return LABEL_PATTERN.test(label) && !label.startsWith(".");
}

/**
 * A label made from a folder's base name, such as "docs" or "Team-notes"
 * for "Team notes": runs of spaces become one "-", and the characters a
 * label may not have are dropped. Null when nothing usable is left.
 */
export function labelFromName(name: string): string | null {
  const label = name
    .trim()
    .replace(/\s+/gu, "-")
    .replace(/[\p{Cc}\p{Cf}/\\%]/gu, "")
    .replace(/^\.+/u, "")
    .slice(0, MAX_FOLDER_LABEL_LENGTH);
  return isFolderLabel(label) ? label : null;
}

/** Whether a file name is one an import reads: `*.md` or `*.markdown`, not hidden. */
export function isFolderDoc(name: string): boolean {
  return !name.startsWith(".") && /\.(?:md|markdown)$/i.test(name);
}

/** Whether the walk skips a folder: a dot-folder such as `.git` or `.obsidian`, or `node_modules`. */
export function isSkippedFolder(name: string): boolean {
  return name.startsWith(".") || SKIPPED_FOLDER_NAMES.includes(name);
}

/**
 * Whether `path` is a file's path inside a folder, as the import takes it:
 * relative, "/"-separated, every segment a plain name (not empty, ".", or
 * "..", no backslash or control character), no segment hidden, and ending
 * in a markdown file name.
 */
export function isFolderPath(path: string): boolean {
  const segments = path.split("/");
  const name = segments.at(-1) ?? "";
  return (
    isFolderDoc(name) &&
    segments.every(
      (segment) =>
        segment !== "" &&
        !segment.startsWith(".") &&
        !/[\\\p{Cc}\p{Cf}]/u.test(segment) &&
        !SKIPPED_FOLDER_NAMES.includes(segment),
    )
  );
}

// A space, control character, or percent sign in a path becomes its
// percent-encoded UTF-8, so the external ID has none (the event refuses
// them) and two paths never share one.
function encodePath(path: string): string {
  return path.replace(/[\s\p{Cc}%]/gu, (char) => encodeURIComponent(char));
}

/** The folder item's external ID: its label. */
export function folderExternalId(label: string): string {
  return label;
}

/** A file's external ID: `<label>/<path>`, with spaces in the path percent-encoded. */
export function folderDocExternalId(label: string, path: string): string {
  return `${label}/${encodePath(path)}`;
}

/** One markdown file of the folder, as the daemon read it. */
export type FolderFile = {
  /** Its path inside the folder, "/"-separated, as `isFolderPath` takes it. */
  path: string;
  text: string;
  /** Its modified time, in epoch milliseconds. */
  modifiedAt: number;
};

// Whether a line opens or closes a fenced code block, whose lines are not
// headings or links.
const FENCE = /^ {0,3}(?:`{3,}|~{3,})/;

function linesOutsideFences(text: string): string[] {
  const lines: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) {
      lines.push(line);
    }
  }
  return lines;
}

/** The text of a file's first `#` heading outside code blocks, or null. */
export function firstHeading(text: string): string | null {
  for (const line of linesOutsideFences(text)) {
    const heading = /^ {0,3}#[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)?.[1]?.trim();
    if (heading !== undefined && heading !== "") {
      return heading;
    }
  }
  return null;
}

// An inline markdown link's target: `[text](target)`, `[text](target "title")`,
// or `[text](<target with spaces>)`. Images (`![alt](...)`) are left out.
const LINK =
  /(?<!!)\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s()<>]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

/**
 * The paths, inside the folder, of the other files in `paths` that the file
 * at `from` links to with relative markdown links, sorted, at most
 * MAX_SOURCE_LINKS. A link with a scheme (`https:`, `file:`), an absolute
 * path, or a `..` that climbs out of the folder is not one.
 */
export function folderLinks(text: string, from: string, paths: ReadonlySet<string>): string[] {
  const base = from.split("/").slice(0, -1);
  const found = new Set<string>();
  for (const line of linesOutsideFences(text)) {
    for (const match of line.matchAll(LINK)) {
      const target = resolveLink(base, match[1] ?? match[2] ?? "");
      if (target !== null && target !== from && paths.has(target)) {
        found.add(target);
      }
    }
  }
  return [...found].sort().slice(0, MAX_SOURCE_LINKS);
}

function resolveLink(base: readonly string[], raw: string): string | null {
  const target = raw.trim().replace(/[#?].*$/s, "");
  // A scheme, such as https: or file:, an absolute path, or nothing left.
  if (target === "" || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("/")) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return null;
  }
  if (decoded.includes("\\")) {
    return null;
  }
  const segments = [...base];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

function isoTime(ms: number): string | null {
  const date = new Date(ms);
  return Number.isFinite(ms) && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

/** The folder itself as one item, the parent of every file in it. */
export function folderItem(label: string, modifiedAt: number): SourceItemBody | null {
  const updatedAt = isoTime(modifiedAt);
  if (!isFolderLabel(label) || updatedAt === null) {
    return null;
  }
  return {
    system: FOLDER_SYSTEM,
    externalId: folderExternalId(label),
    type: FOLDER_ITEM_TYPE,
    title: label,
    status: "open",
    updatedAt,
    via: "daemon",
  };
}

/**
 * A file as one item: its first `#` heading as the title, else its file
 * name; its text as the excerpt (the importer scrubs secrets, then cuts it
 * to MAX_EXCERPT_LENGTH); its modified time as `updatedAt`; its relative
 * links to the other files in `paths` as `links`; and the folder as its
 * parent. No `url`: the item names no place on a disk. Null for a path
 * `isFolderPath` refuses, one that looks like a secret, or one too long
 * for an external ID.
 */
export function folderDocItem(
  label: string,
  file: FolderFile,
  paths: ReadonlySet<string>,
): SourceItemBody | null {
  const updatedAt = isoTime(file.modifiedAt);
  const externalId = folderDocExternalId(label, file.path);
  if (
    !isFolderLabel(label) ||
    !isFolderPath(file.path) ||
    // The scrub covers the text, not the external ID, so a path that looks
    // like a secret is left out.
    findSecret(file.path) !== undefined ||
    updatedAt === null ||
    externalId.length > MAX_EXTERNAL_ID_LENGTH
  ) {
    return null;
  }
  const links = folderLinks(file.text, file.path, paths)
    .filter((path) => findSecret(path) === undefined)
    .map((path) => folderDocExternalId(label, path))
    .filter((id) => id.length <= MAX_EXTERNAL_ID_LENGTH);
  const excerpt = file.text.trim();
  return {
    system: FOLDER_SYSTEM,
    externalId,
    type: FOLDER_ITEM_TYPE,
    title: firstHeading(file.text) ?? (file.path.split("/").at(-1) as string),
    status: "open",
    updatedAt,
    ...(excerpt === "" ? {} : { excerpt }),
    parent: folderExternalId(label),
    ...(links.length === 0 ? {} : { links }),
    via: "daemon",
  };
}

/** What `importFolder` reads: the folder as the daemon found it. */
export type FolderImportOptions = {
  label: string;
  /** The folder's own modified time, in epoch milliseconds. */
  modifiedAt: number;
  /** At most MAX_IMPORT_DOCS files; any more are left out. */
  files: readonly FolderFile[];
  sink: ImportSink;
  signal?: AbortSignal;
};

/**
 * Imports a folder once: the folder item, then each file, through the
 * shared import run, so secrets are scrubbed, a retracted item stays out,
 * and only a new version is written. A second import of an unchanged
 * folder writes nothing, and an edited file writes one item. A file that
 * was deleted writes nothing: its last version stays in the memory.
 */
export async function importFolder(options: FolderImportOptions): Promise<ImportReport> {
  const run = new SourceImport(options.sink, options.signal);
  const files = options.files.slice(0, MAX_IMPORT_DOCS);
  const paths = new Set(files.map((file) => file.path));
  try {
    const folder = folderItem(options.label, options.modifiedAt);
    if (folder !== null) {
      await run.offer(folder);
    }
    for (const file of files) {
      const item = folderDocItem(options.label, file, paths);
      if (item !== null) {
        await run.offer(item);
      }
    }
  } catch (error) {
    if (error instanceof ImportStoppedError) {
      return run.report(error.stop);
    }
    throw error;
  }
  return run.report(null);
}
