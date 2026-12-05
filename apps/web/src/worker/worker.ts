// The dedicated worker that owns every project store. Only the tab that
// holds the Web Lock starts it (see app/client.ts), because OPFS lets one
// worker open a store and the page thread cannot open one at all.

import { IndexedDbSecretStore, relateWasmStore } from "@commons/core";
import initRelate, { RelateDb } from "@relate/relate-wasm";
import relateWasmUrl from "@relate/relate-wasm/relate_bg.wasm?url";
import sampleUrl from "../../../../data/sample-events.json?url";
import type { Persistence, Reply, Request, WorkerMessage } from "../shared/protocol";
import { browserEmbedder } from "./embedder";
import { plainProjectFile } from "./projectFile";
import { opfsRegistry, type RegistryDirectory } from "./registry";
import { CommonsService, isStorageLocked, type SampleData, ServiceError } from "./service";
import { noSummaries, unavailableInvites, unavailableSync } from "./stubs";

declare const self: DedicatedWorkerGlobalScope;

/** The OPFS folder Relate's WebAssembly build keeps its stores in. */
const RELATE_OPFS_FOLDER = "relate";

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
        if (error instanceof DOMException && error.name === "NotFoundError") {
          return [];
        }
        throw error;
      }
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
    sync: unavailableSync,
    invites: unavailableInvites,
    summaries: noSummaries,
    // The assistant calls only the provider origins in PROVIDER_INFO, which the CSP allows.
    assistant: { fetch: (input, init) => fetch(input, init) },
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
