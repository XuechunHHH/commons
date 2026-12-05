// Helpers for the LLD-08 tests: a project on an in-memory store that tests
// write events to, read back as a ProjectView.

import { HybridClock } from "../clock.js";
import type { Event, EventBody, EventKind } from "../events.js";
import { Projector } from "../projector.js";
import type { GraphStore } from "../store.js";
import { nodeMemoryStore, TEST_CREATOR, TEST_EPOCH_MS, TEST_PROJECT } from "../test-support.js";
import { draftEvent, type EventAuthor } from "./draft.js";
import { type ProjectView, readProjectView } from "./view.js";

/** A test project: its store, its Projector, and a writer whose clock moves 1 ms per event. */
export type TestProject = {
  store: GraphStore;
  projector: Projector;
  writer: EventAuthor;
  /** Writes one event and returns its ID. */
  write<K extends EventKind>(kind: K, body: EventBody<K>): Promise<string>;
  /** Applies events and fails if any is not applied. */
  applyAll(events: readonly Event[]): Promise<void>;
  view(): Promise<ProjectView>;
};

/** Opens a fresh test project. Its clock starts at `startMs`. */
export async function openTestProject(
  options: { project?: string; startMs?: number; store?: GraphStore } = {},
): Promise<TestProject> {
  const project = options.project ?? TEST_PROJECT;
  const store = options.store ?? nodeMemoryStore();
  const projector = await Projector.open(store, { project, creator: TEST_CREATOR });
  let ms = options.startMs ?? TEST_EPOCH_MS;
  const writer: EventAuthor = {
    project,
    author: TEST_CREATOR,
    clock: new HybridClock(TEST_CREATOR, { wallClock: () => ms++ }),
  };
  const applyAll = async (events: readonly Event[]) => {
    const { outcomes } = await projector.apply([...events]);
    for (const outcome of outcomes) {
      if (outcome.status !== "applied") {
        throw new Error(`event not applied: ${JSON.stringify(outcome)}`);
      }
    }
  };
  return {
    store,
    projector,
    writer,
    async write(kind, body) {
      const { event, id } = await draftEvent(writer, kind, body);
      await applyAll([event]);
      return id;
    },
    applyAll,
    view: () => readProjectView(projector, TEST_CREATOR),
  };
}

/** A file source for imports. */
export const TEST_SOURCE = { path: "work/billing.md", commit: "0123abc" } as const;
