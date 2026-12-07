// Relay storage in a local folder, one subfolder per project:
//
//   <root>/<project>/manifests/<version>.json   the manifest chain
//   <root>/<project>/spent.json                 spent invite keys
//   <root>/<project>/envelopes/<eventId>.<author>.json
//   <root>/<project>/keyrecords/<envelope hash>.json
//   <root>/<project>/tombstones/<eventId>
//   <root>/<project>/bundles/<id>.json
//   <root>/<project>/active.json                the last activity time, for expiry
//
// Every name is checked against its ID pattern before it touches a path, so
// no input can leave the project's folder. Every file is written to a
// temporary name and renamed into place, so a crash never leaves half a
// file. Manifests, the spent list, and tombstones are also flushed to disk,
// with their folder, so they are durable when the promise resolves; so is
// the deletion of a spent invite's bundle.

import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  EVENT_ID_PATTERN,
  type KeyRecord,
  MEMBER_ID_PATTERN,
  PROJECT_ID_PATTERN,
  type RelayManifest,
  type SpentInvite,
} from "@commons/core";
import type { ProjectSnapshot, ProjectStorage, StoredRelayEnvelope } from "@commons/relay-core";

/** A BLAKE2b-256 hash in unpadded base64url: an envelope hash or a bundle ID. */
const HASH_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The width of a manifest version in its file name, so names sort in version order. */
const VERSION_DIGITS = 10;

function checked(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) {
    throw new TypeError(`not a valid ${what}`);
  }
  return value;
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/**
 * Reads a file that must never silently read as empty: a manifest or the
 * spent invite list. Missing is undefined; unreadable throws, so the project
 * fails closed instead of loading as "nothing spent".
 */
async function readJsonStrict(path: string, what: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `the stored ${what} is corrupt; the project will not open until it is repaired`,
    );
  }
}

/** Reads a JSON file. A missing or unreadable file counts as missing, never as an error. */
async function readJson(path: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function list(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
}

/** The suffix of a file being written. `load` skips such files. */
const TEMPORARY_SUFFIX = ".tmp";

/** Flushes a folder, so a rename or a deletion in it survives a power loss. */
async function syncFolder(dir: string): Promise<void> {
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes a file through a temporary name and renames it, so readers never see half of it. */
async function writeAtomically(path: string, text: string): Promise<void> {
  const temporary = `${path}${TEMPORARY_SUFFIX}`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

/** Like `writeAtomically`, and flushes the file and its folder before returning. */
async function writeDurably(path: string, text: string): Promise<void> {
  const temporary = `${path}${TEMPORARY_SUFFIX}`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  await syncFolder(dirname(path));
}

export class FolderProjectStorage implements ProjectStorage {
  readonly #dir: string;
  /** Each stored event's author, which is part of its file name. Filled by `load`. */
  readonly #authors = new Map<string, string>();

  constructor(root: string, project: string) {
    this.#dir = join(root, checked(project, PROJECT_ID_PATTERN, "project ID"));
  }

  #path(...parts: string[]): string {
    return join(this.#dir, ...parts);
  }

  async #ensure(sub: string): Promise<string> {
    const dir = this.#path(sub);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async load(): Promise<ProjectSnapshot> {
    const manifests: unknown[] = [];
    for (const name of await list(this.#path("manifests"))) {
      if (name.endsWith(".json")) {
        const manifest = await readJsonStrict(this.#path("manifests", name), "manifest");
        if (manifest === undefined) {
          throw new Error("a stored manifest disappeared while the project was opening");
        }
        manifests.push(manifest);
      }
    }
    const spentValue = await readJsonStrict(this.#path("spent.json"), "spent invite list");
    if (spentValue !== undefined && !Array.isArray(spentValue)) {
      throw new Error("the stored spent invite list is corrupt; the project will not open");
    }
    const spent = (spentValue ?? []) as SpentInvite[];
    const events: { eventId: string; author: string }[] = [];
    let usage = 0;
    this.#authors.clear();
    for (const name of await list(this.#path("envelopes"))) {
      const parts = name.split(".");
      const [eventId, author, extension] = parts;
      if (
        parts.length === 3 &&
        extension === "json" &&
        eventId !== undefined &&
        author !== undefined &&
        EVENT_ID_PATTERN.test(eventId) &&
        MEMBER_ID_PATTERN.test(author)
      ) {
        // An envelope that does not read back, such as one a power loss left
        // empty after its rename, is deleted, so the relay asks for it again
        // instead of claiming an event it cannot serve.
        const path = this.#path("envelopes", name);
        const stored = (await readJson(path)) as StoredRelayEnvelope | undefined;
        if (stored?.envelope?.eventId !== eventId || typeof stored.hash !== "string") {
          await rm(path, { force: true });
          continue;
        }
        events.push({ eventId, author });
        this.#authors.set(eventId, author);
        usage += (await stat(path)).size;
      } else if (name.endsWith(TEMPORARY_SUFFIX)) {
        await rm(this.#path("envelopes", name), { force: true });
      }
    }
    for (const sub of ["keyrecords", "bundles"]) {
      for (const name of await list(this.#path(sub))) {
        if (name.endsWith(TEMPORARY_SUFFIX)) {
          continue;
        }
        usage += (await stat(this.#path(sub, name))).size;
      }
    }
    const active = (await readJson(this.#path("active.json"))) as { at?: unknown } | undefined;
    return {
      manifests,
      spentInvites: spent,
      events,
      usage,
      lastActive: typeof active?.at === "number" ? active.at : undefined,
    };
  }

  async appendManifest(version: number, manifest: RelayManifest): Promise<void> {
    const dir = await this.#ensure("manifests");
    const name = `${String(version).padStart(VERSION_DIGITS, "0")}.json`;
    await writeDurably(join(dir, name), JSON.stringify(manifest));
  }

  async writeSpentInvites(spent: readonly SpentInvite[]): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await writeDurably(this.#path("spent.json"), JSON.stringify(spent));
  }

  #envelopeName(eventId: string, author: string): string {
    checked(eventId, EVENT_ID_PATTERN, "event ID");
    checked(author, MEMBER_ID_PATTERN, "member ID");
    return `${eventId}.${author}.json`;
  }

  async getEnvelope(eventId: string): Promise<StoredRelayEnvelope | undefined> {
    const author = this.#authors.get(checked(eventId, EVENT_ID_PATTERN, "event ID"));
    if (author === undefined) {
      return undefined;
    }
    return (await readJson(this.#path("envelopes", this.#envelopeName(eventId, author)))) as
      | StoredRelayEnvelope
      | undefined;
  }

  async putEnvelope(item: StoredRelayEnvelope): Promise<void> {
    const { eventId, author } = item.envelope;
    const dir = await this.#ensure("envelopes");
    await writeAtomically(join(dir, this.#envelopeName(eventId, author)), JSON.stringify(item));
    this.#authors.set(eventId, author);
  }

  async getKeyRecord(envelopeHash: string): Promise<KeyRecord | undefined> {
    const name = `${checked(envelopeHash, HASH_ID_PATTERN, "envelope hash")}.json`;
    return (await readJson(this.#path("keyrecords", name))) as KeyRecord | undefined;
  }

  async putKeyRecord(envelopeHash: string, record: KeyRecord): Promise<void> {
    const dir = await this.#ensure("keyrecords");
    const name = `${checked(envelopeHash, HASH_ID_PATTERN, "envelope hash")}.json`;
    await writeAtomically(join(dir, name), JSON.stringify(record));
  }

  async retract(eventId: string): Promise<void> {
    const dir = await this.#ensure("tombstones");
    await writeDurably(join(dir, checked(eventId, EVENT_ID_PATTERN, "event ID")), "");
    const stored = await this.getEnvelope(eventId);
    if (stored !== undefined) {
      await rm(this.#path("keyrecords", `${checked(stored.hash, HASH_ID_PATTERN, "hash")}.json`), {
        force: true,
      });
      await syncFolder(this.#path("keyrecords")).catch(() => undefined);
    }
  }

  async isRetracted(eventId: string): Promise<boolean> {
    try {
      await stat(this.#path("tombstones", checked(eventId, EVENT_ID_PATTERN, "event ID")));
      return true;
    } catch (error) {
      if (isMissing(error)) {
        return false;
      }
      throw error;
    }
  }

  async getBundle(id: string): Promise<unknown | undefined> {
    return readJson(this.#path("bundles", `${checked(id, HASH_ID_PATTERN, "bundle ID")}.json`));
  }

  async putBundle(id: string, bundle: unknown): Promise<void> {
    const dir = await this.#ensure("bundles");
    await writeAtomically(
      join(dir, `${checked(id, HASH_ID_PATTERN, "bundle ID")}.json`),
      JSON.stringify(bundle),
    );
  }

  /** Durable on return: a spent invite's bundle must never come back after a power loss. */
  async deleteBundle(id: string): Promise<void> {
    const path = this.#path("bundles", `${checked(id, HASH_ID_PATTERN, "bundle ID")}.json`);
    try {
      await stat(path);
    } catch (error) {
      if (isMissing(error)) {
        return;
      }
      throw error;
    }
    await rm(path, { force: true });
    await syncFolder(this.#path("bundles"));
  }

  async touch(now: number): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await writeAtomically(this.#path("active.json"), JSON.stringify({ at: now }));
  }

  async deviceAuthors(): Promise<ReadonlyMap<string, string>> {
    const value = await readJsonStrict(this.#path("devices.json"), "device author list");
    if (value === undefined) {
      return new Map();
    }
    const entries =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.entries(value)
        : undefined;
    if (entries === undefined || entries.some(([, author]) => typeof author !== "string")) {
      throw new Error(`devices.json in ${this.#dir} is corrupt; restore it from a backup`);
    }
    return new Map(entries as [string, string][]);
  }

  async bindDevice(device: string, author: string): Promise<void> {
    const current = Object.fromEntries(await this.deviceAuthors());
    // The first binding stands, as in the Durable Object's INSERT OR IGNORE.
    if (current[device] !== undefined) {
      return;
    }
    current[device] = author;
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await writeDurably(this.#path("devices.json"), JSON.stringify(current));
  }

  /**
   * The project's last activity time, read from its one small file, so the
   * expiry sweep does not open projects that are still active.
   */
  static async lastActive(root: string, project: string): Promise<number | undefined> {
    const dir = join(root, checked(project, PROJECT_ID_PATTERN, "project ID"));
    const active = (await readJson(join(dir, "active.json"))) as { at?: unknown } | undefined;
    return typeof active?.at === "number" ? active.at : undefined;
  }

  async destroy(): Promise<void> {
    await rm(this.#dir, { recursive: true, force: true });
    this.#authors.clear();
  }
}

/** The project IDs that have a folder under `root`. Used only to expire idle projects. */
export async function storedProjects(root: string): Promise<string[]> {
  return (await list(root)).filter((name) => PROJECT_ID_PATTERN.test(name));
}
