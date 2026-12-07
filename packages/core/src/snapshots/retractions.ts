// Which retractions count, by the rule the Projector applies: a `Retracted`
// takes effect only when its author wrote the target, or created the project,
// and only on a target of the kind it names.
// The target's author is in its envelope's plain-text header, so this works
// even after the target's key record is gone.

import { type Event, eventId, type UnknownEvent } from "../events.js";

/** Returns the author of an event from its envelope, or undefined if it is not stored. */
export type AuthorOf = (eventId: string) => string | undefined | Promise<string | undefined>;

/**
 * The targets of the `Retracted` events in `events` that take effect: each
 * one's author is the target's author or the project's creator, and, when
 * the target is among `events`, it is of the kind the retraction names.
 */
export async function effectiveRetractionTargets(
  events: Iterable<Event | UnknownEvent>,
  authorOf: AuthorOf,
  creator: string,
): Promise<Set<string>> {
  const all = [...events];
  const kinds = new Map<string, string>();
  for (const event of all) {
    kinds.set(await eventId(event), event.kind);
  }
  const targets = new Set<string>();
  for (const event of all) {
    if (event.kind !== "Retracted") {
      continue;
    }
    const { target, targetKind } = event.body as { target?: unknown; targetKind?: unknown };
    if (typeof target !== "string") {
      continue;
    }
    const kind = kinds.get(target);
    if (kind !== undefined && kind !== targetKind) {
      continue;
    }
    if (event.author === creator || event.author === (await authorOf(target))) {
      targets.add(target);
    }
  }
  return targets;
}
