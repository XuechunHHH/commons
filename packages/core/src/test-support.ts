// Helpers shared by the core tests. Excluded from the build, so it may use
// Node.js modules and the dev dependencies.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Database } from "@relate/relate";
import { initSync, RelateDb } from "@relate/relate-wasm";
import { formatHlc } from "./clock.js";
import { type EventBody, type EventKind, type EventOf, eventId, parseEvent } from "./events.js";
import { Projector } from "./projector.js";
import { type GraphStore, relateNodeStore, relateWasmStore } from "./store.js";

/** The project every test event belongs to. */
export const TEST_PROJECT = "billing-rewrite";

/** The member who created the test project. Most test events are theirs. */
export const TEST_CREATOR = "ana";

/** The clock time of the first test event: 2026-12-04T00:00:00Z. */
export const TEST_EPOCH_MS = Date.UTC(2026, 11, 4);

export type EventOptions = {
  author?: string | undefined;
  ms?: number | undefined;
  counter?: number | undefined;
  agent?: string | undefined;
  project?: string | undefined;
  sig?: string | undefined;
};

/** Builds and validates an event of `kind`. */
export function makeEvent<K extends EventKind>(
  kind: K,
  body: EventBody<K>,
  options: EventOptions = {},
): EventOf<K> {
  const author = options.author ?? TEST_CREATOR;
  const event = {
    v: 1,
    kind,
    project: options.project ?? TEST_PROJECT,
    author,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    hlc: formatHlc({
      ms: options.ms ?? TEST_EPOCH_MS,
      counter: options.counter ?? 0,
      member: author,
    }),
    body,
    ...(options.sig === undefined ? {} : { sig: options.sig }),
  };
  return parseEvent(event) as EventOf<K>;
}

/** Builds an event and returns it with its ID. */
export async function makeEventWithId<K extends EventKind>(
  kind: K,
  body: EventBody<K>,
  options: EventOptions = {},
): Promise<{ event: EventOf<K>; id: string }> {
  const event = makeEvent(kind, body, options);
  return { event, id: await eventId(event) };
}

/** A fresh in-memory store on Relate's Node.js build. */
export function nodeMemoryStore(): GraphStore {
  return relateNodeStore(Database.open(":memory:").connect());
}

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

/** The two store builds, for tests that run against both. */
export const STORE_BUILDS = [
  { name: "node", open: nodeMemoryStore },
  { name: "wasm", open: wasmMemoryStore },
] as const;

/** A Projector for the test project on a fresh in-memory Node.js store. */
export function openTestProjector(store: GraphStore = nodeMemoryStore()): Promise<Projector> {
  return Projector.open(store, { project: TEST_PROJECT, creator: TEST_CREATOR });
}
