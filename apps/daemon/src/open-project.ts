// Opens a project's .rl store with Relate's Node.js build and builds the
// ProjectMemory over it. Relate 1.5.0 lets only one process open a file, and
// has no close: the store stays open until the process ends.

import { appendFile, readFile } from "node:fs/promises";
import { type GraphStore, Projector, relateNodeStore, type SigningKeyPair } from "@commons/core";
import type { SocketFactory } from "@commons/core/sync";
import { Database } from "@relate/relate";
import { EventWriter } from "./event-writer.js";
import { type CommonsHome, PRIVATE_FILE_MODE, readJsonFile, writePrivateJson } from "./home.js";
import type { DeviceIdentity } from "./identity.js";
import { type BriefCursor, type BriefCursors, ProjectMemory } from "./memory.js";
import { isRunning } from "./processes.js";
import type { ProjectSettings } from "./project.js";
import { ProjectSync } from "./sync/service.js";

/** Thrown when another process holds the project's store open. */
export class StoreBusyError extends Error {
  override readonly name = "StoreBusyError";
}

/** Thrown when the store cannot be opened for another reason, such as a damaged file. */
export class StoreOpenError extends Error {
  override readonly name = "StoreOpenError";
}

// The message Relate 1.5.0 gives when another process holds the file.
const RELATE_LOCKED_MESSAGE = "internal error";

/** An open project: its memory, sync if it has it, and a way to flush the store to disk. */
export type OpenProject = {
  memory: ProjectMemory;
  store: GraphStore;
  projector: Projector;
  /** Writes this device's own events, such as imported source items, through sync when it has it. */
  writer: EventWriter;
  /** Sync, for a project made with sync, unless `sync: false` was passed. Not started yet. */
  sync: ProjectSync | undefined;
  checkpoint(): void;
};

/** Opens a project's store file, or an in-memory store when `file` is ":memory:". */
export async function openProject(options: {
  home: CommonsHome;
  settings: ProjectSettings;
  identity: DeviceIdentity;
  file?: string;
  now?: () => number;
  /** Whether to set up sync for a project that has it. True by default. */
  sync?: boolean;
  /** For sync: the key that signs hello, such as an invite key while joining. */
  signer?: SigningKeyPair;
  socket?: SocketFactory;
  onNotice?: (text: string) => void;
}): Promise<OpenProject> {
  const file = options.file ?? options.home.storeFile(options.settings.id);
  let database: Database;
  let connection: ReturnType<Database["connect"]>;
  try {
    database = Database.open(file);
    connection = database.connect();
    // The open is lazy; the first statement fails if another process holds the file.
    connection.query("RETURN 1 AS ok");
  } catch (error) {
    const message = (error as Error).message;
    const host = await readJsonFile(options.home.socketTokenFile(options.settings.id)).catch(
      () => undefined,
    );
    const hostPid = (host as { pid?: unknown } | undefined)?.pid;
    // Relate 1.5.0 reports a held file, a damaged file, and an unreadable
    // file all as "internal error", so the message names every cause unless
    // a running host shows the file is held.
    if (typeof hostPid === "number" && isRunning(hostPid)) {
      throw new StoreBusyError(`Another Commons process (pid ${hostPid}) holds ${file} open.`);
    }
    if (message === RELATE_LOCKED_MESSAGE) {
      throw new StoreBusyError(
        `Could not open ${file}. Another Commons process may be opening it, or the file is damaged or unreadable.`,
      );
    }
    throw new StoreOpenError(`Could not open ${file}: ${message}`);
  }
  const store = relateNodeStore(connection);
  const projector = await Projector.open(store, {
    project: options.settings.id,
    creator: options.settings.creator,
  });
  const checkpoint = () => {
    if (file !== ":memory:") {
      database.checkpoint();
    }
  };
  const sync =
    options.sync !== false && options.settings.sync !== undefined
      ? await ProjectSync.open({
          home: options.home,
          settings: options.settings,
          identity: options.identity,
          projector,
          store,
          afterReceive: checkpoint,
          ...(options.signer === undefined ? {} : { signer: options.signer }),
          ...(options.socket === undefined ? {} : { socket: options.socket }),
          ...(options.onNotice === undefined ? {} : { onNotice: options.onNotice }),
          ...(options.now === undefined ? {} : { now: options.now }),
        })
      : undefined;
  const writer = await EventWriter.open({
    store,
    projector,
    project: options.settings.id,
    author: options.identity.memberId,
    afterWrite: checkpoint,
    ...(sync === undefined ? {} : { publish: (event) => sync.write(event) }),
    ...(options.now === undefined ? {} : { wallClock: options.now }),
  });
  sync?.attachWriter(writer);
  const cursors =
    file === ":memory:" ? memoryCursors() : await fileCursors(options.home, options.settings.id);
  const memory = new ProjectMemory({
    store,
    projector,
    writer,
    settings: options.settings,
    cursors,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { memory, store, projector, writer, sync, checkpoint };
}

/** Brief cursors and arrivals kept in memory only. */
export function memoryCursors(): BriefCursors {
  const cursors = new Map<string, BriefCursor | string>();
  const arrivals: string[] = [];
  return {
    get: (agent) => cursors.get(agent),
    set: async (agent, cursor) => {
      cursors.set(agent, cursor);
    },
    arrivals: () => arrivals,
    addArrivals: async (ids) => {
      arrivals.push(...ids);
    },
  };
}

// Brief cursors in the project's state file, and the arrival log next to
// it, one event ID per line. Only the process holding the store writes
// them, so there is one writer.
async function fileCursors(home: CommonsHome, project: string): Promise<BriefCursors> {
  const path = home.stateFile(project);
  // Older versions kept clock cursors under briefCursors. The new cursors go
  // under briefPositions, so an older version that reads this file still
  // finds only cursors it understands.
  const value = (await readJsonFile(path)) as
    | { briefCursors?: Record<string, string>; briefPositions?: Record<string, BriefCursor> }
    | undefined;
  const legacy = value?.briefCursors ?? {};
  const cursors = new Map(Object.entries(value?.briefPositions ?? {}));
  const arrivalsPath = home.arrivalsFile(project);
  let text = "";
  try {
    text = await readFile(arrivalsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  // A line torn by a crash names no event; the event is added again in full.
  const arrivals = text.split("\n").filter((line) => line !== "");
  return {
    get: (agent) => cursors.get(agent) ?? legacy[agent],
    set: async (agent, cursor) => {
      cursors.set(agent, cursor);
      await writePrivateJson(path, {
        briefCursors: legacy,
        briefPositions: Object.fromEntries(cursors),
      });
    },
    arrivals: () => arrivals,
    addArrivals: async (ids) => {
      // The leading newline ends a line a crash may have torn, so it never
      // joins the next ID; the empty line it leaves is skipped on load.
      await appendFile(arrivalsPath, `\n${ids.join("\n")}\n`, { mode: PRIVATE_FILE_MODE });
      arrivals.push(...ids);
    },
  };
}
