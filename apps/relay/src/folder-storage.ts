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
// no input can leave the project's folder. Manifests and the spent list are
// written to a temporary file, flushed to disk, and renamed into place, so
// they are durable when the promise resolves.

import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

async function isMissing(error: unknown): Promise<boolean> {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (await isMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

async function list(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if (await isMissing(error)) {
      return [];
    }
    throw error;
  }
}

/** Writes a file through a temporary name, flushed before the rename, so readers never see half of it. */
async function writeDurably(path: string, text: string): Promise<void> {
  const temporary = `${path}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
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
        manifests.push(await readJson(this.#path("manifests", name)));
      }
    }
    const spent = ((await readJson(this.#path("spent.json"))) ?? []) as SpentInvite[];
    const events: { eventId: string; author: string }[] = [];
    let usage = 0;
    this.#authors.clear();
    for (const name of await list(this.#path("envelopes"))) {
      const [eventId, author, extension] = name.split(".");
      if (
        extension === "json" &&
        eventId !== undefined &&
        author !== undefined &&
        EVENT_ID_PATTERN.test(eventId) &&
        MEMBER_ID_PATTERN.test(author)
      ) {
        events.push({ eventId, author });
        this.#authors.set(eventId, author);
        usage += (await stat(this.#path("envelopes", name))).size;
      }
    }
    for (const sub of ["keyrecords", "bundles"]) {
      for (const name of await list(this.#path(sub))) {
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
    await writeFile(join(dir, this.#envelopeName(eventId, author)), JSON.stringify(item), {
      mode: 0o600,
    });
    this.#authors.set(eventId, author);
  }

  async getKeyRecord(envelopeHash: string): Promise<KeyRecord | undefined> {
    const name = `${checked(envelopeHash, HASH_ID_PATTERN, "envelope hash")}.json`;
    return (await readJson(this.#path("keyrecords", name))) as KeyRecord | undefined;
  }

  async putKeyRecord(envelopeHash: string, record: KeyRecord): Promise<void> {
    const dir = await this.#ensure("keyrecords");
    const name = `${checked(envelopeHash, HASH_ID_PATTERN, "envelope hash")}.json`;
    await writeFile(join(dir, name), JSON.stringify(record), { mode: 0o600 });
  }

  async retract(eventId: string): Promise<void> {
    const dir = await this.#ensure("tombstones");
    await writeDurably(join(dir, checked(eventId, EVENT_ID_PATTERN, "event ID")), "");
    const stored = await this.getEnvelope(eventId);
    if (stored !== undefined) {
      await rm(this.#path("keyrecords", `${checked(stored.hash, HASH_ID_PATTERN, "hash")}.json`), {
        force: true,
      });
    }
  }

  async isRetracted(eventId: string): Promise<boolean> {
    try {
      await stat(this.#path("tombstones", checked(eventId, EVENT_ID_PATTERN, "event ID")));
      return true;
    } catch (error) {
      if (await isMissing(error)) {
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
    await writeFile(
      join(dir, `${checked(id, HASH_ID_PATTERN, "bundle ID")}.json`),
      JSON.stringify(bundle),
      {
        mode: 0o600,
      },
    );
  }

  async deleteBundle(id: string): Promise<void> {
    await rm(this.#path("bundles", `${checked(id, HASH_ID_PATTERN, "bundle ID")}.json`), {
      force: true,
    });
  }

  async touch(now: number): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await writeFile(this.#path("active.json"), JSON.stringify({ at: now }), { mode: 0o600 });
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
