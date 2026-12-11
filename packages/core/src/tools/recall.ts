// The `recall` tool's facts and decisions, shared by the daemon's MCP server
// and the web app's assistant. One Cypher query per kind
// (queries/recall-facts.cypher, queries/recall-decisions.cypher) finds the
// candidates on the project's Relate store: visible, recorded by the time
// asked about, and holding at least one of the query's words. Only those
// candidates are ranked here, by how many words each holds.

import { compareCodeUnits } from "../canonical.js";
import { MAX_LIST_LENGTH } from "../crypto/validate.js";
import { MEMBER_NAMES, RECALL_DECISIONS, RECALL_FACTS } from "../queries/index.js";
import type { GraphRow, GraphStore } from "../store.js";
import { nameOf } from "./describe.js";
import { showDate } from "./time.js";

/** A fact as `recall` returns it. */
export type RecalledFact = {
  id: string;
  text: string;
  about: string[];
  sources: string[];
  scope: string;
  by: string | null;
  date: string;
};

/** A decision as `recall` returns it, current as of the time asked about. */
export type RecalledDecision = {
  id: string;
  choice: string;
  reason: string;
  by: string | null;
  date: string;
  current: boolean;
  supersedes: string[];
  superseded_by: string[];
};

/**
 * The words of a query, lowercase and without repeats: runs of letters and
 * digits of two or more characters. `recall` matches any of them; `check` and
 * `why` match a decision whose choice holds all of them, in any order.
 */
export function queryWords(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2);
  return [...new Set(words)].slice(0, MAX_LIST_LENGTH);
}

/**
 * The words a decision's choice must hold for `check` and `why`: the query's
 * words, or the whole text, lowercase, when it has none (such as "C").
 */
export function choiceWords(text: string): string[] {
  const words = queryWords(text);
  return words.length > 0 ? words : [text.toLowerCase()];
}

/**
 * The facts and decisions that hold any of `words` (lowercase), recorded by
 * `at` (epoch milliseconds), best match first, then the newest. A decision
 * is current as of `at` if no decision recorded by then supersedes it.
 */
export async function recallMatches(
  store: GraphStore,
  words: readonly string[],
  at: number,
): Promise<{ facts: RecalledFact[]; decisions: RecalledDecision[] }> {
  const params = { words: [...words], at };
  const names = new Map(
    (await store.run(MEMBER_NAMES)).map((row) => [String(row.key), String(row.name ?? row.key)]),
  );
  const factRows = await store.run(RECALL_FACTS, params);
  const decisionRows = await store.run(RECALL_DECISIONS, params);
  const facts = ranked(factRows, words, (row) => [String(row.text), ...strings(row.about)]).map(
    (row) => ({
      id: String(row.id),
      text: String(row.text),
      about: strings(row.about).sort(compareCodeUnits),
      sources: (Array.isArray(row.sources) ? (row.sources as GraphRow[]) : [])
        .map((source) => ({ kind: String(source.kind), ref: String(source.ref) }))
        .sort((a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.ref, b.ref))
        .map((source) => `${source.kind}: ${source.ref}`),
      scope: String(row.scope),
      by: nameOf(names, row.author),
      date: showDate(Number(row.at)),
    }),
  );
  const decisions = ranked(decisionRows, words, (row) => [
    String(row.choice),
    String(row.reason),
  ]).map((row) => {
    const newer = strings(row.supersededBy).sort(compareCodeUnits);
    return {
      id: String(row.id),
      choice: String(row.choice),
      reason: String(row.reason),
      by: nameOf(names, row.author),
      date: showDate(Number(row.at)),
      current: newer.length === 0,
      supersedes: strings(row.supersedes).sort(compareCodeUnits),
      superseded_by: newer,
    };
  });
  return { facts, decisions };
}

// The rows by how many words their texts hold, then newest, then by ID.
function ranked(
  rows: GraphRow[],
  words: readonly string[],
  texts: (row: GraphRow) => string[],
): GraphRow[] {
  return rows
    .map((row) => {
      const lower = texts(row).map((text) => text.toLowerCase());
      return {
        row,
        score: words.filter((word) => lower.some((text) => text.includes(word))).length,
      };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.row.at) - Number(a.row.at) ||
        compareCodeUnits(String(a.row.id), String(b.row.id)),
    )
    .map(({ row }) => row);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
