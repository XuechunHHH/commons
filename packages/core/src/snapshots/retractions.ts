// Which retractions count, by the rule the Projector applies: a `Retracted`
// takes effect only when its author wrote the target, or created the project.
// The target's author is in its envelope's plain-text header, so this works
// even after the target's key record is gone.

import type { Event, UnknownEvent } from "../events.js";

/** Returns the author of an event from its envelope, or undefined if it is not stored. */
export type AuthorOf = (eventId: string) => string | undefined | Promise<string | undefined>;

/**
 * The targets of the `Retracted` events in `events` that take effect: each
 * one's author is the target's author or the project's creator.
 */
export async function effectiveRetractionTargets(
  events: Iterable<Event | UnknownEvent>,
  authorOf: AuthorOf,
  creator: string,
): Promise<Set<string>> {
  const targets = new Set<string>();
  for (const event of events) {
    if (event.kind !== "Retracted") {
      continue;
    }
    const { target } = event.body as { target?: unknown };
    if (typeof target !== "string") {
      continue;
    }
    if (event.author === creator || event.author === (await authorOf(target))) {
      targets.add(target);
    }
  }
  return targets;
}
