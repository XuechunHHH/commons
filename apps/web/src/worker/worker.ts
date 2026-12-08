// The dedicated worker that owns every project store. Only the tab that
// holds the Web Lock starts it (see app/client.ts), because OPFS lets one
// worker open a store and the page thread cannot open one at all.

import { IndexedDbSecretStore, relateWasmStore } from "@commons/core";
import { type OpfsDirectoryHandle, opfsStorage } from "@commons/core/storage";
import initRelate, { RelateDb } from "@relate/relate-wasm";
import relateWasmUrl from "@relate/relate-wasm/relate_bg.wasm?url";
import sampleUrl from "../../../../data/sample-events.json?url";
import type { Persistence, Reply, Request, WorkerMessage } from "../shared/protocol";
import { browserEmbedder } from "./embedder";
import { plainProjectFile } from "./projectFile";
import { opfsRegistry, type RegistryDirectory } from "./registry";
import { CommonsService, isStorageLocked, type SampleData, ServiceError } from "./service";
import { noSummaries } from "./stubs";
import type { StateFile } from "./sync/syncStore";

declare const self: DedicatedWorkerGlobalScope;

/** The OPFS folder Relate's WebAssembly build keeps its stores in. */
const RELATE_OPFS_FOLDER = "relate";

/** The OPFS folder each project's sync store lives in, one folder per store name. */
const SYNC_OPFS_FOLDER = "commons-sync";

/** The sync store's state file, next to its envelopes. */
const SYNC_STATE_FILE = "state.json";

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

async function removeFolder(parent: FileSystemDirectoryHandle, folder: string, name: string) {
  try {
    const dir = await parent.getDirectoryHandle(folder);
    await dir.removeEntry(name, { recursive: true });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

// A text file in an OPFS folder: missing reads as undefined, a write replaces it whole.
function stateFile(dir: FileSystemDirectoryHandle): StateFile {
  return {
    async read() {
      try {
        return await (await (await dir.getFileHandle(SYNC_STATE_FILE)).getFile()).text();
      } catch (error) {
        if (isNotFound(error)) {
          return undefined;
        }
        throw error;
      }
    },
    async write(text) {
      const writable = await (
        await dir.getFileHandle(SYNC_STATE_FILE, { create: true })
      ).createWritable();
      await writable.write(text);
      await writable.close();
    },
  };
}

function post(message: WorkerMessage, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

// `persist()` is only exposed to windows, so the owning tab asks for it and
// the worker reads the answer with `persisted()`.
async function persistence(): Promise<Persistence> {
  if (typeof navigator.storage?.persisted !== "function") {
    return "unsupported";
  }
  return (await navigator.storage.persisted()) ? "persisted" : "refused";
}

async function boot(): Promise<CommonsService> {
  await initRelate({ module_or_path: relateWasmUrl });
  const root = await navigator.storage.getDirectory();
  return CommonsService.start({
    openStore: async (name) => {
      const db = await RelateDb.open(`opfs://${name}`);
      return { store: relateWasmStore(db), close: () => db.free() };
    },
    listStores: async () => {
      try {
        const folder = await root.getDirectoryHandle(RELATE_OPFS_FOLDER);
        const names: string[] = [];
        for await (const name of (folder as unknown as { keys(): AsyncIterable<string> }).keys()) {
          names.push(name);
        }
        return names;
      } catch (error) {
        // No folder yet means no stores. Any other failure must not look like an empty device.
        if (isNotFound(error)) {
          return [];
        }
        throw error;
      }
    },
    deleteStore: async (name) => {
      await removeFolder(root, RELATE_OPFS_FOLDER, name);
      await removeFolder(root, SYNC_OPFS_FOLDER, name);
    },
    syncPlace: async (name) => {
      const folder = await root.getDirectoryHandle(SYNC_OPFS_FOLDER, { create: true });
      const dir = await folder.getDirectoryHandle(name, { create: true });
      return { storage: opfsStorage(dir as unknown as OpfsDirectoryHandle), state: stateFile(dir) };
    },
    memoryStore: () => {
      const db = new RelateDb();
      return { store: relateWasmStore(db), close: () => db.free() };
    },
    registry: opfsRegistry(root as unknown as RegistryDirectory),
    secrets: new IndexedDbSecretStore(),
    embedder: browserEmbedder(),
    loadSample: async () => {
      const response = await fetch(sampleUrl);
      if (!response.ok) {
        throw new Error(`the sample project didn't load (HTTP ${response.status})`);
      }
      return (await response.json()) as SampleData;
    },
    persist: persistence,
    notify: (notice) => post({ type: "notice", notice }),
    now: Date.now,
    projectFile: plainProjectFile,
    summaries: noSummaries,
    // The L3 build names a local relay here, so browser tests never reach the hosted one.
    ...(import.meta.env.VITE_COMMONS_RELAY_URL
      ? { defaultRelayUrl: String(import.meta.env.VITE_COMMONS_RELAY_URL) }
      : {}),
    // The assistant calls only the provider origins in PROVIDER_INFO, which the CSP allows.
    assistant: { fetch: (input, init) => fetch(input, init) },
    // GitHub imports call only https://api.github.com, which the worker's CSP allows.
    github: { fetch: (input, init) => fetch(input, init) },
  });
}

const service = boot();

self.onmessage = async (message: MessageEvent<Request>) => {
  const { id, method, params } = message.data;
  let reply: Reply;
  const transfer: Transferable[] = [];
  try {
    const result = await (await service).handle(method, params as never);
    if (method === "exportProject") {
      transfer.push((result as { bytes: Uint8Array }).bytes.buffer as ArrayBuffer);
    }
    reply = { id, ok: true, result };
  } catch (error) {
    const known = error instanceof ServiceError;
    const text = error instanceof Error ? error.message : String(error);
    reply = {
      id,
      ok: false,
      error: {
        code: known ? error.code : isStorageLocked(error) ? "storage-locked" : "internal",
        // Engine errors never carry parameters (see GraphStoreError), so the text is safe to show.
        message: known ? text : `Something went wrong in the worker: ${text}`,
      },
    };
  }
  post({ type: "reply", reply }, transfer);
};
