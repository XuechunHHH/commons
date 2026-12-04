// The time slider's data: the project as of one snapshot, and what changed
// between two.

import { type Event, type EventKind, eventId, readEvent, type UnknownEvent } from "../events.js";
import { Projector } from "../projector.js";
import type { SnapshotStorage } from "../storage/storage.js";
import type { GraphStore } from "../store.js";
import { applyInBatches } from "./export.js";
import type { HashFunction } from "./hash.js";
import { loadEventIds, type Manifest, SnapshotIntegrityError } from "./manifest.js";

/**
 * Returns the event with ID `id`, or undefined if it cannot be read, such as
 * a retracted event whose key record is gone. In the app it opens the
 * event's envelope (LLD-05); it may read a local copy first.
 */
export type EventLoader = (id: string) => Promise<unknown>;

/** The group, in a diff, of events that could not be read. */
export const UNREADABLE = "unreadable";

/**
 * Event IDs grouped by event kind, each list sorted. An event of a kind this
 * code does not know is grouped under its own kind.
 */
export type EventsByKind = Partial<Record<EventKind | typeof UNREADABLE | string, string[]>>;

// An event of a newer version or an unknown kind is returned unchanged; the
// Projector stores it without projecting it.
async function loadChecked(
  id: string,
  loadEvent: EventLoader,
): Promise<Event | UnknownEvent | undefined> {
  const input = await loadEvent(id);
  if (input === undefined) {
    return undefined;
  }
  const { event } = readEvent(input);
  if ((await eventId(event)) !== id) {
    throw new SnapshotIntegrityError(`the event loaded for ${id} has another ID`);
  }
  return event;
}

/** What `openSnapshot` needs. */
export type OpenSnapshotOptions = {
  storage: SnapshotStorage;
  manifest: Manifest;
  hash: HashFunction;
  loadEvent: EventLoader;
  /** A fresh, empty graph store, such as an in-memory Relate database. */
  store: GraphStore;
  /**
   * The member who created the project, as `Projector.open` needs it: the
   * creator recorded in the live project's `Project` node. LLD-05's
   * follow-up replaces this with a signed record.
   */
  creator: string;
};

/** A project as of one snapshot. */
export type OpenedSnapshot = {
  /** A Projector holding the graph built from just the snapshot's events. */
  projector: Projector;
  /** The IDs of events applied. */
  applied: string[];
  /** The IDs of the snapshot's events that could not be read, sorted. */
  unreadable: string[];
};

/**
 * Builds the project as it was at `manifest`: reads the manifest's event
 * IDs, loads those events, checks each one hashes to its ID, and applies
 * them to a new Projector on `store`, in clock order and in batches (see
 * `applyInBatches`).
 */
export async function openSnapshot(options: OpenSnapshotOptions): Promise<OpenedSnapshot> {
  const { storage, manifest, hash, loadEvent, store, creator } = options;
  const ids = await loadEventIds(storage, manifest.root, hash);
  const events: (Event | UnknownEvent)[] = [];
  const unreadable: string[] = [];
  for (const id of ids) {
    const event = await loadChecked(id, loadEvent);
    if (event === undefined) {
      unreadable.push(id);
    } else {
      events.push(event);
    }
  }
  const projector = await Projector.open(store, { project: manifest.project, creator });
  const { outcomes } = await applyInBatches(projector, events);
  const applied = outcomes.flatMap((outcome) => (outcome.status === "applied" ? [outcome.id] : []));
  return { projector, applied, unreadable };
}

/** What changed between two snapshots. */
export type SnapshotDiff = {
  /** Events in `to` but not in `from`. */
  added: EventsByKind;
  /** Events in `from` but not in `to`. Empty when `to` is later on one device's chain. */
  removed: EventsByKind;
};

/** What `diffSnapshots` needs. */
export type DiffSnapshotsOptions = {
  storage: SnapshotStorage;
  from: Manifest;
  to: Manifest;
  hash: HashFunction;
  loadEvent: EventLoader;
};

async function groupByKind(ids: readonly string[], loadEvent: EventLoader): Promise<EventsByKind> {
  const groups: EventsByKind = {};
  for (const id of ids) {
    const kind = (await loadChecked(id, loadEvent))?.kind ?? UNREADABLE;
    const group = groups[kind] ?? [];
    group.push(id);
    groups[kind] = group;
  }
  return groups;
}

/**
 * The events added and removed between two snapshots, grouped by kind for
 * display. Only the events in the difference are loaded.
 */
export async function diffSnapshots(options: DiffSnapshotsOptions): Promise<SnapshotDiff> {
  const { storage, from, to, hash, loadEvent } = options;
  if (from.project !== to.project) {
    throw new SnapshotIntegrityError("the two snapshots belong to different projects");
  }
  const before = await loadEventIds(storage, from.root, hash);
  const after = await loadEventIds(storage, to.root, hash);
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: await groupByKind(
      after.filter((id) => !beforeSet.has(id)),
      loadEvent,
    ),
    removed: await groupByKind(
      before.filter((id) => !afterSet.has(id)),
      loadEvent,
    ),
  };
}
