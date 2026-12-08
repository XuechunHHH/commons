// What the agent tools do with source items (LLD-10), shared by the daemon's
// MCP server and the web app's assistant: `decide` and `remember` cite an
// imported item by reference, `recall` finds items by their words, and
// `brief` lists the open ones in current milestones. The MCP server keeps
// its 10 tools; these only widen what the tools read and accept.

import { compareCodeUnits } from "../canonical.js";
import { EVENT_ID_PATTERN } from "../ids.js";
import type { Projector, SourceItemView } from "../projector.js";
import { formatSourceRef, parseSourceRef } from "./ids.js";
import { cutText, SOURCE_FIELDS, sourceItemText } from "./item.js";
import { currentSourceItems } from "./views.js";

/** How much of an item's excerpt `recall` returns. */
export const RECALL_EXCERPT_LENGTH = 300;

/** What a citation resolved to, or why it was refused. The message says how to fix the call. */
export type ResolvedCitations =
  /** `ids` is every resolved ID once, in the order given; `facts` and `items` split them. */
  { ok: true; ids: string[]; facts: string[]; items: string[] } | { ok: false; message: string };

/** A source item as `recall` and `brief` return it. */
export type SourceItemRow = {
  id: string;
  /** The reference to cite it by, such as github:owner/repo#12. */
  ref: string;
  system: string;
  type: string;
  title: string;
  status: string;
  state: string | null;
  url: string;
  updated: string;
};

function notImported(ref: string): string {
  return `No imported item is "${ref}". Import it into the project first, or cite a fact instead.`;
}

/**
 * Resolves `decide`'s based_on: a fact ID stays a fact, and a reference such
 * as github:owner/repo#12, or a source item's ID, becomes the item's ID. A
 * reference to an item the project hasn't imported, or has retracted, is
 * refused with a message that names it.
 */
export async function resolveBasedOn(
  projector: Projector,
  values: readonly string[],
): Promise<ResolvedCitations> {
  const facts = new Set((await projector.facts()).map((fact) => fact.id));
  const items = new Map((await projector.sourceItems()).map((item) => [item.id, item]));
  const resolved = { ids: new Set<string>(), facts: new Set<string>(), items: new Set<string>() };
  for (const value of values) {
    const ref = parseSourceRef(value);
    if (ref !== null) {
      const id = await projector.sourceItemId(ref.system, ref.externalId);
      if (!items.has(id)) {
        return { ok: false, message: notImported(value) };
      }
      resolved.ids.add(id);
      resolved.items.add(id);
    } else if (!EVENT_ID_PATTERN.test(value)) {
      return {
        ok: false,
        message: `"based_on" holds fact IDs (64 lowercase hex characters) or references to imported items such as github:owner/repo#12. Call recall to find them.`,
      };
    } else if (facts.has(value)) {
      resolved.ids.add(value);
      resolved.facts.add(value);
    } else if (items.has(value)) {
      resolved.ids.add(value);
      resolved.items.add(value);
    } else {
      return {
        ok: false,
        message: `No fact has id "${value}". Call recall with words from that fact to find its id.`,
      };
    }
  }
  return {
    ok: true,
    ids: [...resolved.ids],
    facts: [...resolved.facts].sort(compareCodeUnits),
    items: [...resolved.items].sort(compareCodeUnits),
  };
}

/**
 * Why `remember` must refuse a source whose ref cites an item, or null: a
 * ref such as github:owner/repo#12 must name an item the project imported.
 * Any other ref is not a citation, and is fine here.
 */
export async function sourceCitationProblem(
  projector: Projector,
  sourceRef: string,
): Promise<string | null> {
  const ref = parseSourceRef(sourceRef);
  if (ref === null) {
    return null;
  }
  const id = await projector.sourceItemId(ref.system, ref.externalId);
  const imported = (await projector.sourceItems()).some((item) => item.id === id);
  return imported ? null : notImported(sourceRef);
}

/** An item as the tools return it. */
export function sourceItemRow(item: SourceItemView): SourceItemRow {
  return {
    id: item.id,
    ref: formatSourceRef(item),
    system: item.system,
    type: item.type,
    title: item.title,
    status: item.status,
    state: item.state,
    url: item.url,
    updated: item.updatedAt.slice(0, 10),
  };
}

/**
 * The source items whose title or excerpt holds any of `words` (lowercase),
 * best match first, then the most recently updated. Only items whose
 * winning version was written by `at` (epoch milliseconds).
 */
export async function recallSourceItems(
  projector: Projector,
  words: readonly string[],
  at: number,
): Promise<(SourceItemRow & { excerpt: string | null })[]> {
  return (await projector.sourceItems())
    .filter((item) => item.at <= at)
    .map((item) => {
      const text = sourceItemText(item.title, item.excerpt).toLowerCase();
      return { item, score: words.filter((word) => text.includes(word)).length };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Date.parse(b.item.updatedAt) - Date.parse(a.item.updatedAt) ||
        compareCodeUnits(a.item.id, b.item.id),
    )
    .map(({ item }) => ({
      ...sourceItemRow(item),
      excerpt: item.excerpt === null ? null : cutText(item.excerpt, RECALL_EXCERPT_LENGTH),
    }));
}

/** The open items in current milestones, as `brief` lists them. */
export async function briefSourceItems(
  projector: Projector,
): Promise<(SourceItemRow & { in: string; due: string | null; assignees: string | null })[]> {
  return (await currentSourceItems(projector)).map(({ item, container }) => ({
    ...sourceItemRow(item),
    in: container.title,
    due: container.due,
    assignees: item.fields[SOURCE_FIELDS.assignees] ?? null,
  }));
}
