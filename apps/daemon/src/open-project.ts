// Opens a project's .rl store with Relate's Node.js build and builds the
// ProjectMemory over it. Relate 1.5.0 lets only one process open a file, and
// has no close: the store stays open until the process ends.

import { type GraphStore, Projector, relateNodeStore } from "@commons/core";
import { Database } from "@relate/relate";
import { EventWriter } from "./event-writer.js";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import type { DeviceIdentity } from "./identity.js";
import { type BriefCursors, ProjectMemory } from "./memory.js";
import type { ProjectSettings } from "./project.js";

/** Thrown when another process holds the project's store open. */
export class StoreBusyError extends Error {
  override readonly name = "StoreBusyError";
}

/** An open project: its memory, and a way to flush the store to disk. */
export type OpenProject = {
  memory: ProjectMemory;
  store: GraphStore;
  checkpoint(): void;
};

/** Opens a project's store file, or an in-memory store when `file` is ":memory:". */
export async function openProject(options: {
  home: CommonsHome;
  settings: ProjectSettings;
  identity: DeviceIdentity;
  file?: string;
  now?: () => number;
}): Promise<OpenProject> {
  const file = options.file ?? options.home.storeFile(options.settings.id);
  let database: Database;
  try {
    database = Database.open(file);
    // The open is lazy; the first statement fails if another process holds the file.
    database.connect().query("RETURN 1 AS ok");
  } catch (error) {
    throw new StoreBusyError(
      `Could not open ${file}. Another Commons process may hold it open: ${(error as Error).message}`,
    );
  }
  const store = relateNodeStore(database.connect());
  const projector = await Projector.open(store, {
    project: options.settings.id,
    creator: options.settings.creator,
  });
  const checkpoint = () => {
    if (file !== ":memory:") {
      database.checkpoint();
    }
  };
  const writer = await EventWriter.open({
    store,
    projector,
    project: options.settings.id,
    author: options.identity.memberId,
    afterWrite: checkpoint,
    ...(options.now === undefined ? {} : { wallClock: options.now }),
  });
  const cursors =
    file === ":memory:"
      ? memoryCursors()
      : await fileCursors(options.home.stateFile(options.settings.id));
  const memory = new ProjectMemory({
    store,
    projector,
    writer,
    settings: options.settings,
    cursors,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { memory, store, checkpoint };
}

/** Brief cursors kept in memory only. */
export function memoryCursors(): BriefCursors {
  const cursors = new Map<string, string>();
  return {
    get: (agent) => cursors.get(agent),
    set: async (agent, hlc) => {
      cursors.set(agent, hlc);
    },
  };
}

// Brief cursors in the project's state file. Only the process holding the
// store writes it, so there is one writer.
async function fileCursors(path: string): Promise<BriefCursors> {
  const value = (await readJsonFile(path)) as { briefCursors?: Record<string, string> } | undefined;
  const cursors = new Map(Object.entries(value?.briefCursors ?? {}));
  return {
    get: (agent) => cursors.get(agent),
    set: async (agent, hlc) => {
      cursors.set(agent, hlc);
      await writePrivateJson(path, { briefCursors: Object.fromEntries(cursors) });
    },
  };
}
