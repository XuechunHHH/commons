// The current-state summary: how the project works today, rebuilt by a pure
// function from finished work items and current decisions, never written by
// hand. A summary lists the facts and decisions it states (its STATES links),
// so a summary built earlier is stale when one of them was superseded,
// contradicted, or retracted since.

import { compareCodeUnits } from "../canonical.js";
import { compareEventOrder } from "../events.js";
import type { DecisionView, FactView } from "../projector.js";
import { isoDate, oneLine } from "./text.js";
import {
  canSee,
  decisionsOf,
  memberName,
  type ProjectView,
  sectionKey,
  sectionsOf,
} from "./view.js";

/** The kinds of summary. */
export const SUMMARY_KINDS = ["current-state"] as const;

/** A summary kind. */
export type SummaryKind = (typeof SUMMARY_KINDS)[number];

/** A summary, and the decisions and facts it states. */
export type Summary = {
  kind: SummaryKind;
  /** The finished work items it was built from, sorted. */
  workItems: string[];
  /** The decisions it states, sorted. */
  decisions: string[];
  /** The facts it states, sorted. */
  facts: string[];
  /** The summary as markdown. */
  text: string;
};

/** Why a summary is stale. */
export type StaleReason =
  /** A decision it states is no longer current. `by` lists the current decisions that replace it. */
  | { kind: "superseded"; decision: string; by: string[] }
  /** A fact it states is contradicted by a visible fact. */
  | { kind: "contradicted"; fact: string; by: string[] }
  /** A section fact it states was rewritten: `by` is the section's latest fact now. */
  | { kind: "replaced"; fact: string; by: string }
  /** A decision or fact it states is gone: retracted, or no longer visible. */
  | { kind: "gone"; id: string };

/**
 * Builds the current-state summary. It states every current decision, and
 * the facts of finished work: their sections, the facts learned while doing
 * their tasks, and the facts their current decisions are based on.
 */
export function buildSummary(view: ProjectView): Summary {
  const closed = view.workItems
    .filter((workItem) => workItem.status === "closed")
    .sort((a, b) => (a.closed ?? 0) - (b.closed ?? 0) || compareCodeUnits(a.id, b.id));
  const closedIds = new Set(closed.map((workItem) => workItem.id));
  const current = view.decisions.filter((decision) => decision.current).sort(compareEventOrder);
  const taskWorkItem = new Map(view.tasks.map((task) => [task.id, task.workItem]));
  // Only facts the viewer may see: never another member's private facts.
  const factsById = new Map(
    view.facts.filter((fact) => canSee(fact, view.viewer)).map((fact) => [fact.id, fact]),
  );
  const stated = new Set<string>();
  for (const workItem of closed) {
    // Only each section's latest text: earlier versions are history.
    for (const { fact } of sectionsOf(view, workItem.id)) {
      stated.add(fact.id);
    }
  }
  for (const fact of factsById.values()) {
    const workItem = fact.task === null ? undefined : taskWorkItem.get(fact.task);
    if (
      fact.section === null &&
      workItem !== null &&
      workItem !== undefined &&
      closedIds.has(workItem)
    ) {
      stated.add(fact.id);
    }
  }
  for (const decision of current) {
    for (const fact of decision.basedOn) {
      if (factsById.has(fact)) {
        stated.add(fact);
      }
    }
  }
  const facts = [...stated].sort(compareCodeUnits);
  const lines = ["# Current state", "", "## Decisions", ""];
  lines.push(
    ...(current.length === 0
      ? ["None yet."]
      : current.map((decision) => decisionLine(view, decision))),
  );
  lines.push("", "## Finished work", "");
  if (closed.length === 0) {
    lines.push("None yet.");
  }
  for (const workItem of closed) {
    lines.push(`- ${oneLine(workItem.title)}`);
    for (const decision of decisionsOf(view, workItem.id).filter((d) => d.current)) {
      lines.push(`  - decided: ${oneLine(decision.choice)}`);
    }
  }
  const factLines = facts
    .map((id) => factsById.get(id))
    .filter((fact): fact is FactView => fact !== undefined)
    .sort(compareEventOrder)
    .map((fact) => `- ${oneLine(fact.text)}${fact.estimate ? " (estimate)" : ""}`);
  if (factLines.length > 0) {
    lines.push("", "## Facts", "", ...factLines);
  }
  return {
    kind: "current-state",
    workItems: closed.map((workItem) => workItem.id).sort(compareCodeUnits),
    decisions: current.map((decision) => decision.id).sort(compareCodeUnits),
    facts,
    text: `${lines.join("\n")}\n`,
  };
}

/**
 * Why `summary` is stale against the project as it is now: a decision it
 * states was superseded, a fact it states is contradicted, or either is gone.
 * Empty when the summary is current.
 */
export function summaryStaleness(
  summary: Summary,
  view: Pick<ProjectView, "decisions" | "facts" | "contradictions"> & {
    viewer?: string | null | undefined;
  },
): StaleReason[] {
  const reasons: StaleReason[] = [];
  const decisions = new Map(view.decisions.map((decision) => [decision.id, decision]));
  const facts = new Map(view.facts.map((fact) => [fact.id, fact]));
  // Each section's latest fact the viewer may see, by work item and heading.
  const latest = new Map<string, FactView>();
  for (const fact of view.facts) {
    if (fact.workItem === null || fact.section === null || !canSee(fact, view.viewer ?? null)) {
      continue;
    }
    const key = `${fact.workItem}\u0000${sectionKey(fact.section)}`;
    const known = latest.get(key);
    if (known === undefined || compareEventOrder(known, fact) < 0) {
      latest.set(key, fact);
    }
  }
  for (const id of summary.decisions) {
    const decision = decisions.get(id);
    if (decision === undefined) {
      reasons.push({ kind: "gone", id });
    } else if (!decision.current) {
      reasons.push({ kind: "superseded", decision: id, by: replacements(view, id) });
    }
  }
  for (const id of summary.facts) {
    const fact = facts.get(id);
    if (fact === undefined) {
      reasons.push({ kind: "gone", id });
      continue;
    }
    if (fact.workItem !== null && fact.section !== null) {
      const now = latest.get(`${fact.workItem}\u0000${sectionKey(fact.section)}`);
      if (now !== undefined && now.id !== id) {
        reasons.push({ kind: "replaced", fact: id, by: now.id });
      }
    }
    const by = view.contradictions
      .filter((contradiction) => contradiction.contradicts === id)
      .map((contradiction) => contradiction.fact)
      .sort(compareCodeUnits);
    if (by.length > 0) {
      reasons.push({ kind: "contradicted", fact: id, by });
    }
  }
  return reasons;
}

/** The current decisions that replace decision `id`, following chains of supersession. */
export function replacements(view: Pick<ProjectView, "decisions">, id: string): string[] {
  const found = new Set<string>();
  const seen = new Set<string>([id]);
  let frontier = [id];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const decision of view.decisions) {
      if (seen.has(decision.id) || !decision.supersedes.some((old) => frontier.includes(old))) {
        continue;
      }
      seen.add(decision.id);
      if (decision.current) {
        found.add(decision.id);
      }
      next.push(decision.id);
    }
    frontier = next;
  }
  return [...found].sort(compareCodeUnits);
}

function decisionLine(view: Pick<ProjectView, "members">, decision: DecisionView): string {
  return `- ${oneLine(decision.choice)} (${oneLine(memberName(view, decision.author))}, ${isoDate(decision.at)}): ${oneLine(decision.reason)}`;
}
