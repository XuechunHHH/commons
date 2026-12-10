// Helpers for the worker's tests: in-memory Relate stores on the WebAssembly
// build, the committed sample, a deterministic stand-in for the embedding
// model, and a service wired to all of them.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type GraphStore, InMemorySecretStore, relateWasmStore } from "@commons/core";
import { memoryStorage } from "@commons/core/storage";
import type { SocketFactory } from "@commons/core/sync";
import { initSync, RelateDb } from "@relate/relate-wasm";
import type { Notice } from "../shared/protocol";
import type { AssistantDeps } from "./assistant/sessions";
import { EMBEDDING_DIMENSIONS, type Embedder } from "./embedder";
import { plainProjectFile } from "./projectFile";
import { memoryRegistry, type RegistryStorage } from "./registry";
import { CommonsService, type SampleData, type ServiceDeps } from "./service";
import type { GitHubDeps } from "./sources";
import { noSummaries } from "./stubs";
import type { SyncPlace } from "./sync/syncHub";

/** The relay tests use unless they start one: nothing listens on the discard port. */
export const UNREACHABLE_RELAY = "ws://127.0.0.1:9";

let wasmReady = false;

/** A fresh in-memory store on Relate's WebAssembly build, loaded in Node.js. */
export function wasmMemoryStore(): GraphStore {
  if (!wasmReady) {
    const require = createRequire(import.meta.url);
    initSync({ module: readFileSync(require.resolve("@relate/relate-wasm/relate_bg.wasm")) });
    wasmReady = true;
  }
  return relateWasmStore(new RelateDb());
}

/** The committed sample file. */
export function readSample(): SampleData {
  // A path, not a URL: happy-dom replaces the global URL in component tests.
  const path = join(dirname(fileURLToPath(import.meta.url)), "../../../../data/sample-events.json");
  return JSON.parse(readFileSync(path, "utf8")) as SampleData;
}

/**
 * A stand-in for the model: each word stem adds to one hashed dimension,
 * then the vector is normalized. Texts that share words are close, so the
 * vector index and the traversal run for real without a 23 MB download.
 */
export const wordEmbedder: Embedder = {
  ready: async () => ({ available: true, note: null }),
  embed: async (text) => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const stem = word.replace(/(ing|ed|es|s)$/, "") || word;
      let hash = 0;
      for (const char of stem) {
        hash = (hash * 31 + char.charCodeAt(0)) % EMBEDDING_DIMENSIONS;
      }
      vector[hash] = (vector[hash] ?? 0) + 1;
    }
    const norm = Math.hypot(...vector) || 1;
    return vector.map((value) => value / norm);
  },
};

/** A test service, and the notices it sent. */
export type TestService = {
  service: CommonsService;
  notices: Notice[];
  stores: Map<string, GraphStore>;
  registry: RegistryStorage;
  deps: ServiceDeps;
  /** Names of durable stores closed so far, in order. */
  closed: string[];
  /** Names of durable stores deleted, after a project failed to be added. */
  deleted: string[];
  syncPlaces: Map<string, SyncPlace>;
  /** How many in-memory stores for past hours were opened and freed. */
  memory: { opened: number; freed: number };
};

/** Starts a service on in-memory stores. `stores` is shared to simulate a reload. */
export async function startTestService(
  options: {
    embedder?: Embedder;
    now?: number;
    stores?: Map<string, GraphStore>;
    registry?: RegistryStorage;
    secrets?: InMemorySecretStore;
    assistant?: AssistantDeps;
    github?: GitHubDeps;
    eventWindow?: number;
    realTime?: boolean;
    /** A relay to sync through: `memoryLink(relay).factory` from relay-core's test support. */
    socket?: SocketFactory;
    /** Shared to simulate a reload, as `stores` is. */
    syncPlaces?: Map<string, SyncPlace>;
  } = {},
): Promise<TestService> {
  const notices: Notice[] = [];
  const closed: string[] = [];
  const deleted: string[] = [];
  const syncPlaces = options.syncPlaces ?? new Map<string, SyncPlace>();
  const memory = { opened: 0, freed: 0 };
  const stores = options.stores ?? new Map<string, GraphStore>();
  const registry = options.registry ?? memoryRegistry();
  const deps: ServiceDeps = {
    // A closed store keeps its data here, as an OPFS store does on disk.
    openStore: async (name) => {
      let store = stores.get(name);
      if (store === undefined) {
        store = wasmMemoryStore();
        stores.set(name, store);
      }
      return { store, close: () => closed.push(name) };
    },
    listStores: async () => [...stores.keys()],
    memoryStore: () => {
      memory.opened++;
      return { store: wasmMemoryStore(), close: () => memory.freed++ };
    },
    registry,
    secrets: options.secrets ?? new InMemorySecretStore(),
    embedder: options.embedder ?? wordEmbedder,
    loadSample: async () => readSample(),
    persist: async () => "persisted",
    notify: (notice) => notices.push(notice),
    // Sync tests use the real clock, because the relay checks invite expiry with it.
    now: options.realTime === true ? Date.now : () => options.now ?? Date.UTC(2026, 11, 10, 22, 0),
    projectFile: plainProjectFile,
    // Each store name keeps its sync store across a simulated reload, as OPFS does.
    syncPlace: async (name) => {
      let place = syncPlaces.get(name);
      if (place === undefined) {
        let text: string | undefined;
        place = {
          storage: memoryStorage(),
          state: {
            read: async () => text,
            write: async (next) => {
              text = next;
            },
          },
        };
        syncPlaces.set(name, place);
      }
      return place;
    },
    deleteStore: async (name) => {
      stores.delete(name);
      syncPlaces.delete(name);
      deleted.push(name);
    },
    ...(options.socket === undefined ? {} : { socket: options.socket, reconnectMaxMs: 200 }),
    summaries: noSummaries,
    // A port nothing listens on: a test that doesn't set a relay never reaches the hosted one.
    defaultRelayUrl: UNREACHABLE_RELAY,
    // No test reaches a real provider: without a fake one, every call fails here.
    assistant: options.assistant ?? {
      fetch: async () => {
        throw new TypeError("No provider in tests.");
      },
    },
    // No test reaches GitHub: without a fake API, every request fails here.
    github: options.github ?? {
      fetch: async () => {
        throw new TypeError("No GitHub in tests.");
      },
    },
    ...(options.eventWindow === undefined ? {} : { eventWindow: options.eventWindow }),
  };
  const service = await CommonsService.start(deps);
  return { service, notices, stores, registry, deps, closed, deleted, memory, syncPlaces };
}
