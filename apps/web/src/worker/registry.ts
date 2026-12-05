// The list of projects on this device, and this device's settings. It holds
// names and goals, never project content: that lives in each project's
// Relate store. The worker keeps it as one JSON file in OPFS.

import type { AssistantProvider } from "../shared/protocol";

/** One project on this device. */
export type ProjectRecord = {
  id: string;
  name: string;
  goal: string | null;
  creator: string;
  sample: boolean;
  /** True for a project created from an imported file, whose events nobody signed. */
  imported?: boolean;
  createdAt: number;
  /** When this device last opened the brief, so the next brief shows what changed since. */
  lastVisit: number | null;
};

/** Everything the registry holds. */
export type RegistryData = {
  version: 1;
  myName: string;
  /** True once the sample project was created, so deleting it later won't bring it back. */
  sampleCreated: boolean;
  assistantProvider: AssistantProvider | null;
  /** The assistant's model, or null (or absent, in older registries) for the provider's default. */
  assistantModel?: string | null;
  projects: ProjectRecord[];
};

/** Where the registry is kept. */
export type RegistryStorage = {
  load(): Promise<RegistryData | undefined>;
  save(data: RegistryData): Promise<void>;
};

/** The name a new device starts with, until the person sets their own. */
export const DEFAULT_MY_NAME = "You";

/** A registry for a device that has never run Commons. */
export function emptyRegistry(): RegistryData {
  return {
    version: 1,
    myName: DEFAULT_MY_NAME,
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
      try {
        const file = await directory.getFileHandle(REGISTRY_FILE);
        const parsed: unknown = JSON.parse(await (await file.getFile()).text());
        return isRegistry(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    },
    async save(data) {
      const file = await directory.getFileHandle(REGISTRY_FILE, { create: true });
      const writable = await file.createWritable();
      await writable.write(JSON.stringify(data));
      await writable.close();
    },
  };
}
