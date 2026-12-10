// The list of projects on this device, and this device's settings. It holds
// names and goals, never project content: that lives in each project's
// Relate store. The worker keeps it as one JSON file in OPFS.

import type { GitHubCursor } from "@commons/core/sources/github";
import type { AssistantProvider, SourceImportSummary } from "../shared/protocol";

/**
 * A GitHub repo connected to a project on this device (LLD-10). Its cursor
 * stays here, never in events; its token is in the secret store.
 */
export type SourceRecord = {
  system: "github";
  /** `owner/repo`: as entered, then as GitHub names it. */
  repo: string;
  cursor: GitHubCursor | null;
  lastImport: SourceImportSummary | null;
};

/** One project on this device. */
export type ProjectRecord = {
  id: string;
  name: string;
  goal: string | null;
  creator: string;
  sample: boolean;
  /** The id of the built-in template the project started from, if any. */
  template?: string;
  /** True for a project created from an imported file, whose events nobody signed. */
  imported?: boolean;
  /**
   * True for a project with keys and a manifest chain, which syncs through
   * the relay (LLD-04). Projects from before sync, the sample, and plain
   * imports live only on this device.
   */
  synced?: boolean;
  createdAt: number;
  /** When this device last opened the brief, so the next brief shows what changed since. */
  lastVisit: number | null;
  /** The sources connected on this device. Absent in registries from before them. */
  sources?: SourceRecord[];
  /**
   * The proposed updates (LLD-12) this device started sending and has not
   * recorded an outcome for: the local claim, so a send that stopped half
   * way is retried only as a recovery, never as a fresh send.
   */
  sendClaims?: string[];
};

/** Everything the registry holds. */
export type RegistryData = {
  version: 1;
  myName: string;
  /** True once the sample project was created, so deleting it later won't bring it back. */
  sampleCreated: boolean;
  /**
   * The sample edition (SAMPLE_EDITION) this device created. Absent in
   * registries from before editions, which hold edition 1.
   */
  sampleEdition?: number;
  assistantProvider: AssistantProvider | null;
  /** The relay every project syncs through; null for the default. */
  relayUrl?: string | null;
  /** Whether the person paused sync for every project on this device. */
  syncPaused?: boolean;
  /** The assistant's model, or null (or absent, in older registries) for the provider's default. */
  assistantModel?: string | null;
  projects: ProjectRecord[];
};

/**
 * Where the registry is kept. `load` returns undefined only when no registry
 * was ever saved. It throws RegistryCorruptError for a file that isn't a
 * registry, and passes any other read error through, so a failing read is
 * never mistaken for a new device.
 */
export type RegistryStorage = {
  load(): Promise<RegistryData | undefined>;
  save(data: RegistryData): Promise<void>;
  /** Moves an unreadable registry aside, so a rebuilt one doesn't overwrite it. */
  setAside?(): Promise<void>;
};

/** Thrown when the registry file exists but isn't a registry. */
export class RegistryCorruptError extends Error {
  override readonly name = "RegistryCorruptError";
}

/** The name older builds gave every new device. A registry that still has it gets a generated name. */
export const LEGACY_DEFAULT_MY_NAME = "You";

/** The prefix of the name a new device starts with, until the person sets their own. */
export const DEFAULT_MY_NAME_PREFIX = "Commons-user-";

/**
 * A starting name such as "Commons-user-4821". The number tells teammates
 * apart before anyone sets a name; a clash only means two people share a label.
 */
export function defaultMyName(random: () => number = Math.random): string {
  return `${DEFAULT_MY_NAME_PREFIX}${1000 + Math.floor(random() * 9000)}`;
}

/** Gives a registry from an older build, still named "You", a generated name. */
export function withDefaultName(
  data: RegistryData,
  random: () => number = Math.random,
): RegistryData {
  return data.myName === LEGACY_DEFAULT_MY_NAME ? { ...data, myName: defaultMyName(random) } : data;
}

/** A registry for a device that has never run Commons. */
export function emptyRegistry(): RegistryData {
  return {
    version: 1,
    myName: defaultMyName(),
    sampleCreated: false,
    assistantProvider: null,
    projects: [],
  };
}

/** A registry kept in memory, for tests. */
export function memoryRegistry(initial?: RegistryData): RegistryStorage {
  let data = initial === undefined ? undefined : structuredClone(initial);
  return {
    load: async () => (data === undefined ? undefined : structuredClone(data)),
    save: async (next) => {
      data = structuredClone(next);
    },
  };
}

/** The part of an OPFS directory handle the registry uses, so tests can pass a fake. */
export type RegistryDirectory = {
  removeEntry?(name: string): Promise<void>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<{
    getFile(): Promise<{ text(): Promise<string> }>;
    createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
  }>;
};

/** The registry's file name in OPFS. */
export const REGISTRY_FILE = "commons-registry.json";

/** Where an unreadable registry is kept, for a person or a later version to recover. */
export const REGISTRY_ASIDE_FILE = "commons-registry.unreadable.json";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "NotFoundError"
  );
}

function isRegistry(value: unknown): value is RegistryData {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { version?: unknown }).version === 1 &&
    Array.isArray((value as { projects?: unknown }).projects)
  );
}

/** A registry kept as one JSON file in an OPFS directory. */
export function opfsRegistry(directory: RegistryDirectory): RegistryStorage {
  return {
    async load() {
      let text: string;
      try {
        const file = await directory.getFileHandle(REGISTRY_FILE);
        text = await (await file.getFile()).text();
      } catch (error) {
        if (isNotFound(error)) {
          return undefined;
        }
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new RegistryCorruptError("the project list is not valid JSON");
      }
      if (!isRegistry(parsed)) {
        throw new RegistryCorruptError("the project list has an unknown shape");
      }
      return parsed;
    },
    async setAside() {
      const file = await directory.getFileHandle(REGISTRY_FILE);
      const text = await (await file.getFile()).text();
      const aside = await directory.getFileHandle(REGISTRY_ASIDE_FILE, { create: true });
      const writable = await aside.createWritable();
      await writable.write(text);
      await writable.close();
    },
    async save(data) {
      const file = await directory.getFileHandle(REGISTRY_FILE, { create: true });
      const writable = await file.createWritable();
      await writable.write(JSON.stringify(data));
      await writable.close();
    },
  };
}
