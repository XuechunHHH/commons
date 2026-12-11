// The "why" traversal, shared by the daemon's MCP tool `why`, the web app's
// assistant, and its decision screens. Each read is one Cypher query on the
// project's Relate store:
//
// - from a decision, follow SUPERSEDES back to the first decision it
//   replaced, with the facts and imported items each step was BASED_ON;
// - from an imported item, follow BASED_ON, SOURCE, and REFERS_TO back to
//   the decisions, facts, and items that rest on it.
//
// A current step whose evidence changed or was contradicted carries
// `flagged`, from the `check` query.
//
// Every node passes core's visibility predicate, so retracted decisions,
// facts, and items never show.

import { compareCodeUnits } from "../canonical.js";
import type { SourceSystem } from "../events.js";
import { EVENT_ID_PATTERN } from "../ids.js";
import { GRAPH_LABELS, type Projector, RELATIONSHIPS, visibleNode } from "../projector.js";
import { formatSourceRef, parseSourceRef } from "../sources/ids.js";
import type { GraphRow, GraphStore } from "../store.js";
import { DEFAULT_ROW_LIMIT } from "./arguments.js";
import { CHECK_TAGS, type CheckFlag, check } from "./check.js";
import { nameOf } from "./describe.js";
import { headOf, MAX_CHAIN_HOPS } from "./head.js";
import { showDate } from "./time.js";

export { headOf, MAX_CHAIN_HOPS };

const L = GRAPH_LABELS;
const R = RELATIONSHIPS;

/** A fact a step rests on, with where it came from. */
export type WhyFact = {
  id: string;
  text: string;
  scope: string;
  /** Each source as `kind: ref`, such as `file: billing/pdf/SPIKE.md`. */
  sources: string[];
};

/** An imported GitHub or Notion item a step rests on. */
export type WhyItem = {
  id: string;
  /** The reference to cite it by, such as github:owner/repo#9. */
  ref: string;
  title: string;
  status: string;
  url: string;
};

/** One step of a decision's chain: hop 0 is the newest decision. */
export type ChainHop = {
  hop: number;
  id: string;
  choice: string;
  reason: string;
  author: string;
  at: number;
  /** True when no visible decision supersedes it. */
  current: boolean;
  facts: WhyFact[];
  items: WhyItem[];
};

// The facts and items a decision `d` rests on, as pattern comprehensions.
const BASED_ON_FACTS =
  `[(d)-[:${R.basedOn}]->(f:${L.fact}) WHERE ${visibleNode("f")} | ` +
  `{id: f.id, text: f.text, scope: f.scope, ` +
  `sources: [(f)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}]}] AS facts`;
const BASED_ON_ITEMS =
  `[(d)-[:${R.basedOn}]->(i:${L.sourceItem}) WHERE ${visibleNode("i")} | ` +
  "{id: i.id, system: i.system, externalId: i.externalId, title: i.title, status: i.status, url: i.url}] AS items";
// Whether a decision `d` is current: no visible decision supersedes it.
const IS_CURRENT = `size([(d)<-[:${R.supersedes}]-(n:${L.decision}) WHERE ${visibleNode("n")} | n.id]) = 0 AS current`;

/**
 * The chain from the decision `head` back through every decision it
 * replaced, nearest first, with each step's facts and items. A retracted
 * step is left out; the chain still follows SUPERSEDES through it.
 */
export async function chainFromHead(store: GraphStore, head: string): Promise<ChainHop[]> {
  const rows = await store.run(
    `MATCH p = (head:${L.decision} {id: $head})-[:${R.supersedes}*0..${MAX_CHAIN_HOPS}]->(d:${L.decision}) ` +
      `WHERE ${visibleNode("d")} ` +
      "WITH d, min(length(p)) AS hop " +
      "RETURN hop, d.id AS id, d.choice AS choice, d.reason AS reason, d.author AS author, d.at AS at, " +
      `${IS_CURRENT}, ${BASED_ON_FACTS}, ${BASED_ON_ITEMS} ` +
      "ORDER BY hop, id",
    { head },
  );
  return rows.map((row) => ({
    hop: Number(row.hop),
    id: String(row.id),
    choice: String(row.choice),
    reason: String(row.reason),
    author: String(row.author),
    at: Number(row.at),
    current: row.current === true,
    facts: factsOf(row.facts),
    items: itemsOf(row.items),
  }));
}

/** What `why` returns, or why it refused. The message says how to fix the call. */
export type WhyResult = { ok: true; value: unknown } | { ok: false; message: string };

/**
 * The `why` tool: the chain behind a decision (an ID, or words from its
 * choice), or what rests on an imported item (a reference such as
 * github:owner/repo#9). Exactly one of `decision` and `source` is given.
 */
export async function why(
  projector: Projector,
  store: GraphStore,
  input: { decision?: string | undefined; source?: string | undefined; limit?: number | undefined },
): Promise<WhyResult> {
  const limit = input.limit ?? DEFAULT_ROW_LIMIT;
  const decision = input.decision?.trim();
  const source = input.source?.trim();
  if ((decision === undefined || decision === "") === (source === undefined || source === "")) {
    return {
      ok: false,
      message:
        'Pass "decision" (a decision ID or words from its choice) or "source" (such as github:owner/repo#9), not both.',
    };
  }
  const names = await memberNames(store);
  return decision !== undefined && decision !== ""
    ? whyDecision(store, names, decision, limit)
    : whySource(projector, store, names, source as string, limit);
}

async function whyDecision(
  store: GraphStore,
  names: Map<string, string>,
  decision: string,
  limit: number,
): Promise<WhyResult> {
  const byId = EVENT_ID_PATTERN.test(decision);
  // An ID matches only itself; words match any visible decision whose choice
  // holds them, exact matches first, then current ones, then the newest.
  const matches = await store.run(
    `MATCH (d:${L.decision}) WHERE ${visibleNode("d")} AND ` +
      (byId ? "d.id = $decision " : "toLower(d.choice) CONTAINS $decision ") +
      `RETURN d.id AS id, d.choice AS choice, d.at AS at, ${IS_CURRENT}`,
    { decision: byId ? decision : decision.toLowerCase() },
  );
  if (matches.length === 0) {
    return {
      ok: false,
      message: byId
        ? `No decision has id "${decision}". Call recall with words from that decision to find its id.`
        : `No decision's choice holds "${decision}". Call recall with other words to find the decision's id.`,
    };
  }
  const wanted = decision.toLowerCase();
  const ranked = matches
    .map((row) => ({
      id: String(row.id),
      choice: String(row.choice),
      at: Number(row.at),
      current: row.current === true,
    }))
    .sort(
      (a, b) =>
        Number(b.choice.toLowerCase() === wanted) - Number(a.choice.toLowerCase() === wanted) ||
        Number(b.current) - Number(a.current) ||
        b.at - a.at ||
        compareCodeUnits(a.id, b.id),
    );
  const asked = ranked[0] as (typeof ranked)[number];
  const head = await headOf(store, asked.id);
  // A current step whose evidence changed or was contradicted is marked (LLD-14).
  const marks = (await check(store, { decision: head })).flags.filter(
    (flag) => flag.kind === "changed" || flag.kind === "contradicted",
  );
  const chain = (await chainFromHead(store, head)).map((step) => ({
    hop: step.hop,
    id: step.id,
    choice: step.choice,
    reason: step.reason,
    by: nameOf(names, step.author),
    date: showDate(step.at),
    current: step.current,
    asked: step.id === asked.id,
    based_on: {
      facts: step.facts,
      items: step.items.map(({ id: _id, ...item }) => item),
    },
    ...flaggedOf(marks, step.id, step.items),
  }));
  return {
    ok: true,
    value: {
      decision: { id: asked.id, choice: asked.choice, current: asked.current },
      // The chain starts at the newest decision that replaced the one asked about.
      head,
      chain: limitRows(chain, limit),
      ...(ranked.length > 1
        ? {
            other_matches: limitRows(
              ranked.slice(1).map(({ id, choice, current }) => ({ id, choice, current })),
              limit,
            ),
          }
        : {}),
    },
  };
}

// A step's check flags, naming the fact by ID or the item by reference.
function flaggedOf(marks: CheckFlag[], step: string, items: WhyItem[]) {
  const flagged = marks
    .filter((flag) => flag.decision.id === step)
    .map((flag) => ({
      kind: flag.kind,
      tag: CHECK_TAGS[flag.kind],
      reason: flag.reason,
      evidence:
        items.find((item) => item.id === flag.evidence?.id)?.ref ?? flag.evidence?.id ?? null,
    }));
  return flagged.length === 0 ? {} : { flagged };
}

async function whySource(
  projector: Projector,
  store: GraphStore,
  names: Map<string, string>,
  source: string,
  limit: number,
): Promise<WhyResult> {
  const ref = parseSourceRef(source);
  if (ref === null) {
    return {
      ok: false,
      message: `"source" must be a reference to an imported item, such as github:owner/repo#9 or notion:<page id>.`,
    };
  }
  const id = await projector.sourceItemId(ref.system, ref.externalId);
  const found = await store.run(
    `MATCH (i:${L.sourceItem} {id: $id}) WHERE ${visibleNode("i")} ` +
      "RETURN i.id AS id, i.system AS system, i.externalId AS externalId, i.title AS title, " +
      "i.status AS status, i.url AS url, i.type AS type",
    { id },
  );
  const item = found[0];
  if (item === undefined) {
    return {
      ok: false,
      message: `No imported item is "${source}". Import it into the project first, or call recall to find one.`,
    };
  }
  // What rests on the item: decisions based on it, facts that cite it, and
  // items that refer to it.
  const rows = await store.run(
    `MATCH (i:${L.sourceItem} {id: $id})<-[r:${R.basedOn}|${R.cites}|${R.refersTo}]-(d) ` +
      `WHERE ${visibleNode("d")} ` +
      "RETURN DISTINCT type(r) AS rel, d.id AS id, d.choice AS choice, d.reason AS reason, " +
      "d.text AS text, d.scope AS scope, d.title AS title, d.system AS system, " +
      "d.externalId AS externalId, d.status AS status, d.url AS url, d.author AS author, d.at AS at, " +
      `[(d)<-[:${R.supersedes}]-(n:${L.decision}) WHERE ${visibleNode("n")} | n.id] AS supersededBy, ` +
      `[(d)-[:${R.sourcedFrom}]->(s:${L.source}) | {kind: s.kind, ref: s.ref}] AS sources ` +
      "ORDER BY at DESC, id",
    { id },
  );
  const decisions = rows
    .filter((row) => row.rel === R.basedOn)
    .map((row) => {
      const newer = strings(row.supersededBy).sort(compareCodeUnits);
      return {
        id: String(row.id),
        choice: String(row.choice),
        reason: String(row.reason),
        by: nameOf(names, row.author),
        date: showDate(Number(row.at)),
        current: newer.length === 0,
        superseded_by: newer,
      };
    });
  const facts = rows
    .filter((row) => row.rel === R.cites)
    .map((row) => ({
      ...factOf(row),
      by: nameOf(names, row.author),
      date: showDate(Number(row.at)),
    }));
  const referredBy = rows
    .filter((row) => row.rel === R.refersTo)
    .map((row) => {
      const { id: _id, ...shown } = itemOf(row);
      return shown;
    });
  const { id: _id, ...shown } = itemOf(item);
  return {
    ok: true,
    value: {
      item: { ...shown, type: String(item.type) },
      decisions: limitRows(decisions, limit),
      facts: limitRows(facts, limit),
      referred_by: limitRows(referredBy, limit),
    },
  };
}

async function memberNames(store: GraphStore): Promise<Map<string, string>> {
  const rows = await store.run(`MATCH (m:${L.member}) RETURN m.key AS key, m.name AS name`);
  return new Map(rows.map((row) => [String(row.key), String(row.name ?? row.key)]));
}

function factOf(row: GraphRow): WhyFact {
  const sources = Array.isArray(row.sources) ? (row.sources as GraphRow[]) : [];
  return {
    id: String(row.id),
    text: String(row.text),
    scope: String(row.scope),
    sources: sources
      .map((source) => ({ kind: String(source.kind), ref: String(source.ref) }))
      .sort((a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.ref, b.ref))
      .map((source) => `${source.kind}: ${source.ref}`),
  };
}

function factsOf(value: unknown): WhyFact[] {
  return (Array.isArray(value) ? (value as GraphRow[]) : [])
    .map(factOf)
    .sort((a, b) => compareCodeUnits(a.id, b.id));
}

function itemOf(row: GraphRow): WhyItem {
  return {
    id: String(row.id),
    ref: formatSourceRef({
      system: String(row.system) as SourceSystem,
      externalId: String(row.externalId),
    }),
    title: String(row.title),
    status: String(row.status),
    url: String(row.url),
  };
}

function itemsOf(value: unknown): WhyItem[] {
  return (Array.isArray(value) ? (value as GraphRow[]) : [])
    .map(itemOf)
    .sort((a, b) => compareCodeUnits(a.id, b.id));
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function limitRows<T>(rows: T[], limit: number): { rows: T[]; truncated: boolean } {
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}
