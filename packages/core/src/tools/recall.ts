// The `recall` tool's facts and decisions, shared by the daemon's MCP server
// and the web app's assistant. One Cypher query per kind finds the
// candidates on the project's Relate store: visible, recorded by the time
// asked about, and holding at least one of the query's words. Only those
// candidates are ranked here, by how many words each holds.

import { compareCodeUnits } from "../canonical.js";
import { GRAPH_LABELS, RELATIONSHIPS, visibleNode } from "../projector.js";
import type { GraphRow, GraphStore } from "../store.js";
import { nameOf } from "./describe.js";
import { showDate } from "./time.js";

const L = GRAPH_LABELS;
const R = RELATIONSHIPS;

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
    (await store.run(`MATCH (m:${L.member}) RETURN m.key AS key, m.name AS name`)).map((row) => [
      String(row.key),
      String(row.name ?? row.key),
    ]),
  );
  const factRows = await store.run(
    `MATCH (f:${L.fact}) WHERE ${visibleNode("f")} AND f.at <= $at ` +
      `WITH f, [(f)-[:${R.about}]->(e:${L.entity}) | e.name] AS about ` +
      "WHERE any(w IN $words WHERE toLower(f.text) CONTAINS w OR any(a IN about WHERE toLower(a) CONTAINS w)) " +
      "RETURN f.id AS id, f.text AS text, f.scope AS scope, f.author AS author, f.at AS at, about, " +
      `[(f)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}] AS sources`,
    params,
  );
  const decisionRows = await store.run(
    `MATCH (d:${L.decision}) WHERE ${visibleNode("d")} AND d.at <= $at ` +
      "AND any(w IN $words WHERE toLower(d.choice) CONTAINS w OR toLower(d.reason) CONTAINS w) " +
      "RETURN d.id AS id, d.choice AS choice, d.reason AS reason, d.author AS author, d.at AS at, " +
      `[(d)-[:${R.supersedes}]->(o:${L.decision}) WHERE ${visibleNode("o")} | o.id] AS supersedes, ` +
      `[(n:${L.decision})-[:${R.supersedes}]->(d) WHERE ${visibleNode("n")} AND n.at <= $at | n.id] AS supersededBy`,
    params,
  );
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
