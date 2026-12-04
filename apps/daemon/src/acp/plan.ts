// Plan steps and project tasks: matching a step to a task by title, and the
// handoff drafted from the steps left at the end of a turn.

import type { PlanEntry } from "@agentclientprotocol/sdk";

/** How similar a plan step and a task title must be to offer a claim. */
export const TITLE_MATCH_THRESHOLD = 0.6;

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "for",
  "in",
  "into",
  "of",
  "on",
  "or",
  "the",
  "to",
  "up",
  "with",
]);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 0 && !STOPWORDS.has(word))
      .map((word) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word)),
  );
}

/** The Dice coefficient of two titles' word sets, from 0 to 1. */
export function titleSimilarity(a: string, b: string): number {
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const word of left) {
    if (right.has(word)) {
      shared += 1;
    }
  }
  return (2 * shared) / (left.size + right.size);
}

/** The task whose title best matches a plan step, if any is similar enough. */
export function bestTaskMatch<T extends { title: string }>(
  step: string,
  tasks: readonly T[],
): T | undefined {
  let best: { task: T; score: number } | undefined;
  for (const task of tasks) {
    const score = titleSimilarity(step, task.title);
    if (score >= TITLE_MATCH_THRESHOLD && (best === undefined || score > best.score)) {
      best = { task, score };
    }
  }
  return best?.task;
}

/** The handoff drafted from a plan: what is completed and what is left. */
export function draftHandoff(
  plan: readonly PlanEntry[],
): { done: string; remaining: string } | undefined {
  const remaining = plan.filter((entry) => entry.status !== "completed");
  if (remaining.length === 0) {
    return undefined;
  }
  const done = plan.filter((entry) => entry.status === "completed");
  return {
    done:
      done.length === 0 ? "Nothing finished yet." : done.map((entry) => entry.content).join("; "),
    remaining: remaining
      .map((entry) =>
        entry.status === "in_progress" ? `${entry.content} (in progress)` : entry.content,
      )
      .join("; "),
  };
}
