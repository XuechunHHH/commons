// Import of a daemon's `.rl` file, which holds the event log and the graph.
// `exportRlFile` in @commons/storage-node copies the file; this reads the
// events out of an opened copy and applies them to a fresh Projector, so the
// graph is rebuilt by the current code. It reads Event nodes with `id`,
// `json`, and `sig` properties, the layout the Projector writes today.
// Relate's browser build cannot open a `.rl` file, so the web app exports
// and imports the portable `.commons` event log instead (see eventlog.ts).

import { compareEventOrder, type Event, eventId, readEvent, type UnknownEvent } from "../events.js";
import {
  type ApplyResult,
  EventIntegrityError,
  GRAPH_LABELS,
  MAX_EVENTS_PER_CALL,
  type Projector,
} from "../projector.js";
import type { GraphStore } from "../store.js";

/**
 * Every event stored in a graph store, as the Projector stored it: the JSON
 * its ID hashes, plus the signature kept with it. Each event is checked to
 * hash to its stored ID. An event of a newer schema version or an unknown
 * kind, which the Projector stores but does not project, is returned
 * unchanged. Sorted by ID.
 */
export async function readStoredEvents(store: GraphStore): Promise<(Event | UnknownEvent)[]> {
  const rows = await store.run(
    `MATCH (e:${GRAPH_LABELS.event}) RETURN e.id AS id, e.json AS json, e.sig AS sig ORDER BY e.id`,
  );
  const events: (Event | UnknownEvent)[] = [];
  for (const row of rows) {
    const stored = JSON.parse(String(row.json)) as Record<string, unknown>;
    const { event } = readEvent(typeof row.sig === "string" ? { ...stored, sig: row.sig } : stored);
    const id = await eventId(event);
    if (id !== row.id) {
      throw new EventIntegrityError(`stored event ${String(row.id)} hashes to ${id}`);
    }
    events.push(event);
  }
  return events;
}

/** The IDs of every event stored in a graph store, sorted. */
export async function readStoredEventIds(store: GraphStore): Promise<string[]> {
  const rows = await store.run(`MATCH (e:${GRAPH_LABELS.event}) RETURN e.id AS id ORDER BY e.id`);
  return rows.map((row) => String(row.id));
}

/**
 * Applies `events` to `target` in clock order, in batches of at most
 * MAX_EVENTS_PER_CALL, and returns one outcome per event in that order.
 * Each batch is its own `apply` call, so a call that fails partway leaves
 * the earlier batches applied; applying the same events again finishes it,
 * because applying an event twice changes nothing.
 */
export async function applyInBatches(
  target: Projector,
  events: readonly (Event | UnknownEvent)[],
): Promise<ApplyResult> {
  const ordered = await Promise.all(
    events.map(async (event) => ({ event, id: await eventId(event) })),
  );
  ordered.sort((a, b) =>
    compareEventOrder({ hlc: a.event.hlc, id: a.id }, { hlc: b.event.hlc, id: b.id }),
  );
  const outcomes: ApplyResult["outcomes"] = [];
  for (let start = 0; start < ordered.length; start += MAX_EVENTS_PER_CALL) {
    const batch = ordered.slice(start, start + MAX_EVENTS_PER_CALL).map(({ event }) => event);
    outcomes.push(...(await target.apply(batch)).outcomes);
  }
  return { outcomes };
}

/**
 * Imports a project: reads every event from `source` (an opened `.rl`
 * file) and applies them to `target`, in clock order and in batches (see
 * `applyInBatches`). The result has one outcome per event: an invalid event
 * or one of another project is rejected on its own and does not stop the
 * others, and an event of a newer version or an unknown kind is stored but
 * not projected, so it survives a later export unchanged. An import that
 * fails partway can be finished by importing again.
 *
 * @throws EventIntegrityError if a stored event no longer hashes to its ID
 */
export async function importProject(source: GraphStore, target: Projector): Promise<ApplyResult> {
  return applyInBatches(target, await readStoredEvents(source));
}
