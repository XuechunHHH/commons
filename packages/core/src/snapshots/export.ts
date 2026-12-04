// Export and import. Export is a copy of the live `.rl` file, which holds the
// event log and the graph; copying the bytes is the job of the code that owns
// the file (the web app's download button, or `exportRlFile` in
// @commons/storage-node). Import reads the events out of an opened copy and
// applies them to a fresh Projector, so the graph is rebuilt by the current
// code and a file from an older version still works.

import { type Event, eventId, parseEvent } from "../events.js";
import {
  type ApplyResult,
  EventIntegrityError,
  GRAPH_LABELS,
  type Projector,
} from "../projector.js";
import type { GraphStore } from "../store.js";

/**
 * Every event stored in a graph store, as the Projector stored it: the JSON
 * its ID hashes, plus the signature kept with it. Each event is checked to
 * hash to its stored ID. Sorted by ID.
 */
export async function readStoredEvents(store: GraphStore): Promise<Event[]> {
  const rows = await store.run(
    `MATCH (e:${GRAPH_LABELS.event}) RETURN e.id AS id, e.json AS json, e.sig AS sig ORDER BY e.id`,
  );
  const events: Event[] = [];
  for (const row of rows) {
    const stored = JSON.parse(String(row.json)) as Record<string, unknown>;
    const event = parseEvent(typeof row.sig === "string" ? { ...stored, sig: row.sig } : stored);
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
 * Imports a project: reads every event from `source` (an opened `.rl`
 * file) and applies them to `target`. The whole import is rejected, with
 * nothing applied, if any event is invalid or belongs to another project.
 */
export async function importProject(source: GraphStore, target: Projector): Promise<ApplyResult> {
  return target.apply(await readStoredEvents(source));
}
