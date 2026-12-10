// The rules the Projector applies to proposed updates (LLD-12), kept apart
// from the proposal helpers so the Projector can import them without a cycle.

import { canonicalJson } from "../canonical.js";

/** The most proposed updates a project may have open at once. Past it, new ones are refused. */
export const MAX_OPEN_UPDATE_PROPOSALS = 50;

/**
 * What makes two proposals "the same change" while one is open: the target
 * and its state or status change, or, for a comment-only proposal, the
 * target and the comment's text. So two proposals to close one issue
 * conflict whatever their comments say.
 */
export function updateChangeKey(
  target: string,
  change: readonly ({ op: string } & Record<string, unknown>)[],
): string {
  const state = change.find((item) => item.op !== "comment");
  return canonicalJson([target, state ?? change[0] ?? null]);
}
