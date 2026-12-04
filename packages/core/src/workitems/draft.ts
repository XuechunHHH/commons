// Builds new events for one member, so work item and markdown code write
// events the same way the daemon and the web app do.

import {
  EVENT_SCHEMA_VERSION,
  type EventBody,
  type EventKind,
  type EventOf,
  eventId,
  parseEvent,
} from "../events.js";

/** Who writes new events, and the clock that orders them. */
export type EventAuthor = {
  project: string;
  /** The member writing the events. The clock must be this member's. */
  author: string;
  /** The agent writing for the member, if any. */
  agent?: string | undefined;
  /** The member's clock, such as a HybridClock. */
  clock: { tick(): string };
};

/** A validated new event with its ID. */
export type Drafted<K extends EventKind> = { event: EventOf<K>; id: string };

/**
 * Builds and validates a new event of `kind`, with a fresh clock value.
 *
 * @throws EventValidationError if the body is invalid
 */
export async function draftEvent<K extends EventKind>(
  writer: EventAuthor,
  kind: K,
  body: EventBody<K>,
): Promise<Drafted<K>> {
  const event = parseEvent({
    v: EVENT_SCHEMA_VERSION,
    kind,
    project: writer.project,
    author: writer.author,
    ...(writer.agent === undefined ? {} : { agent: writer.agent }),
    hlc: writer.clock.tick(),
    body,
  }) as EventOf<K>;
  return { event, id: await eventId(event) };
}
