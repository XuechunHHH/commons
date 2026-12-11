// The `check` query (LLD-14): which current decisions have a problem in their recorded support, by
// their provenance and the consistency of what they rest on. Commons does
// not know whether a decision is true. It checks what the graph records:
// what each decision rests on, whether it was retracted, whether what it
// says changed or it was reopened after the decision, and whether a later
// fact is recorded as contradicting it. Closing or finishing an item is
// not a change. Contradictions are the ones agents and people recorded.
//
// One Cypher query on the project's Relate store reads every current
// decision in scope with the conditions of the four rules (small lookups
// resolve a decision or task argument and member names); a second reads
// the versions of any item updated after a decision, to compare what it
// said then and now. Times are compared in epoch milliseconds throughout: a
// decision's `at` is its clock's milliseconds, and a source item's
// `updatedAtMs` is its `updatedAt` parsed to milliseconds.

import { compareCodeUnits } from "../canonical.js";
import { SOURCE_KINDS, type SourceSystem } from "../events.js";
import { EVENT_ID_PATTERN } from "../ids.js";
import { GRAPH_LABELS, RELATIONSHIPS, sourceVersionWins, visibleNode } from "../projector.js";
import { SOURCE_SYSTEM_NAMES, type SourceItemBody, sourceTextHash } from "../sources/item.js";
import type { GraphRow, GraphStore } from "../store.js";
import { nameOf } from "./describe.js";
import { headOf } from "./head.js";

const L = GRAPH_LABELS;
const R = RELATIONSHIPS;

/** What a flag says about a decision, in the order the Brief ranks equal flags. */
export const CHECK_KINDS = ["changed", "contradicted", "no-evidence", "agent-only"] as const;

/** One of CHECK_KINDS. */
export type CheckKind = (typeof CHECK_KINDS)[number];

/** The word each kind shows as. */
export const CHECK_TAGS = {
  changed: "Changed",
  contradicted: "Contradicted",
  "no-evidence": "No evidence",
  "agent-only": "Agent-only",
} as const satisfies Record<CheckKind, string>;

/** How many flags a brief lists in `to_check`. */
export const BRIEF_CHECK_FLAGS = 3;

/** One decision whose recorded support has a problem, and why. */
export type CheckFlag = {
  kind: CheckKind;
  decision: { id: string; choice: string; at: string; author: string; agent: string | null };
  /** One short sentence, such as "Rests on GitHub #9, which changed on Dec 10." */
  reason: string;
  evidence: null | {
    id: string;
    /** Such as "GitHub #9: Finance needs a PDF attached to each invoice". */
    label: string;
    /** The text the decision relied on: the newest version updated by the decision's time. */
    used: string | null;
    /** The current text. */
    now: string | null;
    changedAt: string | null;
    url: string | null;
  };
};

/** What `check` returns: the flags, how many decisions it checked, and how long it took. */
export type CheckResult = { flags: CheckFlag[]; decisions: number; ms: number };

/** What `check` checks: one decision, a task's decisions, or every current decision. */
export type CheckInput = {
  /** A decision's ID, or words from its choice. Its newest replacement is checked. */
  decision?: string | undefined;
  /** A task's ID: the current decisions of its work item, and those resting on facts learned while doing it. */
  task?: string | undefined;
  /** Check as of this time, in epoch milliseconds: decisions, facts, versions, retractions, and reaffirmations recorded later do not count. Which decision replaced a named one is read as of now. */
  at?: number | undefined;
};

/** Thrown for a `check` call that names no known decision or task. The message says how to fix it. */
export class CheckInputError extends Error {
  override readonly name = "CheckInputError";
}

// Sources a person or tool can go back to. "other" is someone's word.
const FIRSTHAND_KINDS = SOURCE_KINDS.filter((kind) => kind !== "other");

// What the query reads of a source item `i` that a decision `d` rests on,
// directly or through a fact: whether it was retracted by `$at`, and each
// version with an `updatedAt` after the decision, with when it was imported.
const ITEM = (i: string) =>
  `{id: ${i}.id, system: ${i}.system, externalId: ${i}.externalId, title: ${i}.title, url: ${i}.url, ` +
  `retractions: COLLECT { MATCH (r:${L.retraction} {target: ${i}.id}) ` +
  `WHERE ${i}.retracted IS NOT NULL AND r.at <= $at RETURN r.at }, ` +
  `changes: COLLECT { MATCH (v:${L.sourceVersion} {item: ${i}.id}) ` +
  `WHERE v.at <= $at AND v.updatedAtMs > d.at RETURN {ms: v.updatedAtMs, at: v.at} }}`;

// Every current decision in scope, with what the four rules need.
const CHECK_QUERY =
  `MATCH (d:${L.decision}) WHERE ${visibleNode("d")} AND d.at <= $at ` +
  "AND ($decision IS NULL OR d.id = $decision) " +
  "AND ($task IS NULL " +
  `OR EXISTS { MATCH (w:${L.workItem})-[:${R.has}]->(:${L.task} {id: $task}) MATCH (w)-[:${R.decided}]->(d) } ` +
  `OR EXISTS { MATCH (d)-[:${R.basedOn}]->(:${L.fact})-[:${R.learnedWhile}]->(:${L.task} {id: $task}) }) ` +
  `AND NOT EXISTS { MATCH (d)<-[:${R.supersedes}]-(n:${L.decision}) WHERE ${visibleNode("n")} AND n.at <= $at } ` +
  "RETURN d.id AS id, d.choice AS choice, d.at AS at, d.author AS author, d.agent AS agent, " +
  `COUNT { MATCH (d)-[:${R.basedOn}]->(x) WHERE x.author IS NOT NULL AND x.at <= $at } AS evidence, ` +
  `COLLECT { MATCH (a:${L.reaffirmation})-[:${R.reaffirms}]->(d) WHERE a.at <= $at RETURN a.at } AS reaffirmed, ` +
  `[(d)-[:${R.basedOn}]->(i:${L.sourceItem}) | ${ITEM("i")}] AS items, ` +
  `[(d)-[:${R.basedOn}]->(f:${L.fact}) WHERE f.author IS NOT NULL AND f.at <= $at | ` +
  "{id: f.id, text: f.text, agent: f.agent, " +
  `retractions: COLLECT { MATCH (r:${L.retraction} {target: f.id}) WHERE f.retracted IS NOT NULL AND r.at <= $at RETURN r.at }, ` +
  `firsthand: COUNT { MATCH (f)-[:${R.sourcedFrom}]->(s:${L.source}) WHERE s.kind IN $firsthand } + ` +
  `COUNT { MATCH (f)-[:${R.cites}]->(:${L.sourceItem}) }, ` +
  `items: [(f)-[:${R.cites}]->(c:${L.sourceItem}) | ${ITEM("c")}], ` +
  `contradictedBy: [(f)-[:${R.contradicts}]-(o:${L.fact}) WHERE ${visibleNode("o")} AND o.at > d.at AND o.at <= $at | ` +
  "{id: o.id, text: o.text, at: o.at}]}] AS facts " +
  "ORDER BY d.at DESC, d.id";

// The versions of changed items, with the text each version held.
const VERSIONS_QUERY =
  `MATCH (v:${L.sourceVersion}) WHERE v.item IN $items AND v.at <= $at AND v.retracted IS NULL ` +
  `MATCH (e:${L.event} {id: v.id}) ` +
  "RETURN v.item AS item, v.id AS id, v.hlc AS hlc, v.at AS at, v.updatedAtMs AS ms, e.json AS json";

type Item = {
  id: string;
  system: SourceSystem | null;
  externalId: string | null;
  title: string | null;
  url: string | null;
  /** When it was retracted, or null. */
  retractedAt: number | null;
  /** Whether a version updated after the decision was imported by `$at`. */
  updatedAfter: boolean;
};

type Fact = {
  id: string;
  text: string | null;
  agent: string | null;
  retractedAt: number | null;
  firsthand: boolean;
  items: Item[];
  contradictedBy: { id: string; text: string; at: number }[];
};

type Version = {
  id: string;
  hlc: string;
  /** Its `updatedAt` in epoch milliseconds, and when it was imported. */
  ms: number;
  at: number;
  /** The hash of its content without state and status (`sourceTextHash`), and whether it is done or closed. */
  content: string;
  finished: boolean;
  text: string;
  updatedAt: string;
  /** Null for a local folder's doc, which has no page on the web. */
  url: string | null;
};

// A cause found by a rule: the time the graph learned of it, and how to show it.
type Cause = { at: number; reason: string; evidence: CheckFlag["evidence"] };

/**
 * Checks the current decisions in scope against the four rules of LLD-14,
 * as of `input.at` (now by default), and returns a flag for each rule a
 * decision breaks, newest cause first. A flag is left out when a person
 * reaffirmed the decision after its cause.
 */
export async function check(store: GraphStore, input: CheckInput = {}): Promise<CheckResult> {
  const started = performance.now();
  const at = input.at ?? Number.MAX_SAFE_INTEGER;
  const decision = await scopeDecision(store, input.decision?.trim(), at);
  const task = input.task?.trim() || null;
  if (task !== null && !(await taskExists(store, task))) {
    throw new CheckInputError(
      `No task has id "${task}". Call tasks to find the task's id, or call check with no argument.`,
    );
  }
  const rows = await store.run(CHECK_QUERY, {
    at,
    decision,
    task,
    firsthand: [...FIRSTHAND_KINDS],
  });
  const names = await memberNames(store);
  const decisions = rows.map((row) => ({
    id: String(row.id),
    choice: String(row.choice),
    at: Number(row.at),
    author: String(row.author),
    agent: nullable(row.agent),
    evidence: Number(row.evidence),
    reaffirmed: Math.max(-1, ...numbers(row.reaffirmed)),
    items: list(row.items).map(itemOf),
    facts: list(row.facts).map(factOf),
  }));
  const changedItems = new Set<string>();
  for (const d of decisions) {
    for (const item of [...d.items, ...d.facts.flatMap((fact) => fact.items)]) {
      if (item.retractedAt === null && item.updatedAfter) {
        changedItems.add(item.id);
      }
    }
  }
  const versions = await itemVersions(store, [...changedItems], at);
  const ranked: { flag: CheckFlag; at: number }[] = [];
  for (const d of decisions) {
    const shown = {
      id: d.id,
      choice: d.choice,
      at: new Date(d.at).toISOString(),
      author: nameOf(names, d.author) ?? d.author,
      agent: d.agent,
    };
    const causes: [CheckKind, Cause[]][] = [
      ["changed", changedCauses(d, versions)],
      ["contradicted", contradictedCauses(d.facts)],
      ["no-evidence", d.evidence === 0 ? [noEvidenceCause(d.at)] : []],
      ["agent-only", agentOnlyCauses(d)],
    ];
    for (const [kind, found] of causes) {
      // Causes a reaffirmation cleared don't count, and each source counts once.
      const open = found.filter((cause) => cause.at >= d.reaffirmed).sort((a, b) => b.at - a.at);
      const newest = open[0];
      // A person's reaffirmation after every cause of this kind clears it.
      if (newest === undefined) {
        continue;
      }
      const more = new Set(open.map((cause) => cause.evidence?.id ?? "")).size - 1;
      ranked.push({
        at: newest.at,
        flag: {
          kind,
          decision: shown,
          reason: more === 0 ? newest.reason : `${newest.reason.slice(0, -1)}, and ${more} more.`,
          evidence: newest.evidence,
        },
      });
    }
  }
  ranked.sort(
    (a, b) =>
      b.at - a.at ||
      CHECK_KINDS.indexOf(a.flag.kind) - CHECK_KINDS.indexOf(b.flag.kind) ||
      compareCodeUnits(a.flag.decision.id, b.flag.decision.id),
  );
  return {
    flags: ranked.map(({ flag }) => flag),
    decisions: decisions.length,
    ms: performance.now() - started,
  };
}

/** What a brief shows of `check`: how many flags, how many decisions were checked, and the top flags. */
export type BriefToCheck = { count: number; decisions: number; flags: CheckFlag[] };

/** Every current decision's check, as a brief's `to_check` shows it: the count and the top BRIEF_CHECK_FLAGS flags. */
export async function briefToCheck(store: GraphStore, at?: number): Promise<BriefToCheck> {
  const result = await check(store, at === undefined ? {} : { at });
  return {
    count: result.flags.length,
    decisions: result.decisions,
    flags: result.flags.slice(0, BRIEF_CHECK_FLAGS),
  };
}

// The decision to check: the newest one that replaced the decision named
// by ID or by words from its choice, as `why` finds it.
async function scopeDecision(
  store: GraphStore,
  decision: string | undefined,
  at: number,
): Promise<string | null> {
  if (decision === undefined || decision === "") {
    return null;
  }
  const byId = EVENT_ID_PATTERN.test(decision);
  const rows = await store.run(
    `MATCH (d:${L.decision}) WHERE ${visibleNode("d")} AND d.at <= $at AND ` +
      (byId ? "d.id = $decision " : "toLower(d.choice) CONTAINS $decision ") +
      `RETURN d.id AS id, d.at AS at, NOT EXISTS { MATCH (d)<-[:${R.supersedes}]-(n:${L.decision}) ` +
      `WHERE ${visibleNode("n")} AND n.at <= $at } AS current ` +
      "ORDER BY current DESC, at DESC, id LIMIT 1",
    { decision: byId ? decision : decision.toLowerCase(), at },
  );
  const found = rows[0];
  if (found === undefined) {
    throw new CheckInputError(
      byId
        ? `No decision has id "${decision}". Call recall with words from that decision to find its id.`
        : `No decision's choice holds "${decision}". Call recall with other words to find the decision's id.`,
    );
  }
  return found.current === true ? String(found.id) : headOf(store, String(found.id));
}

async function taskExists(store: GraphStore, task: string): Promise<boolean> {
  const rows = await store.run(
    `MATCH (t:${L.task} {id: $task}) WHERE ${visibleNode("t")} RETURN t.id AS id`,
    { task },
  );
  return rows.length > 0;
}

async function memberNames(store: GraphStore): Promise<Map<string, string>> {
  const rows = await store.run(`MATCH (m:${L.member}) RETURN m.key AS key, m.name AS name`);
  return new Map(rows.map((row) => [String(row.key), String(row.name ?? row.key)]));
}

// Each changed item's versions imported by `at`, in winning order, best first.
async function itemVersions(
  store: GraphStore,
  items: string[],
  at: number,
): Promise<Map<string, Version[]>> {
  const byItem = new Map<string, Version[]>();
  if (items.length === 0) {
    return byItem;
  }
  for (const row of await store.run(VERSIONS_QUERY, { items, at })) {
    const body = (JSON.parse(String(row.json)) as { body: SourceItemBody }).body;
    const version = {
      id: String(row.id),
      hlc: String(row.hlc),
      ms: Number(row.ms),
      at: Number(row.at),
      content: await sourceTextHash(body),
      finished: FINISHED_STATUSES.has(body.status),
      text: String(body.excerpt ?? body.title),
      updatedAt: String(body.updatedAt),
      url: body.url ?? null,
    };
    byItem.set(String(row.item), [...(byItem.get(String(row.item)) ?? []), version]);
  }
  for (const list of byItem.values()) {
    list.sort((a, b) => (sourceVersionWins(a, b) ? -1 : sourceVersionWins(b, a) ? 1 : 0));
  }
  return byItem;
}

function changedCauses(
  d: { at: number; items: Item[]; facts: Fact[] },
  versions: Map<string, Version[]>,
): Cause[] {
  const causes: Cause[] = [];
  for (const item of d.items) {
    causes.push(...itemCause(item, d.at, versions, ""));
  }
  for (const fact of d.facts) {
    if (fact.retractedAt !== null) {
      causes.push({
        at: fact.retractedAt,
        reason: `Rests on a fact that was retracted on ${shortDate(fact.retractedAt)}.`,
        evidence: {
          id: fact.id,
          label: "A retracted fact",
          used: null,
          now: null,
          changedAt: new Date(fact.retractedAt).toISOString(),
          url: null,
        },
      });
      continue;
    }
    for (const item of fact.items) {
      causes.push(...itemCause(item, d.at, versions, "a fact from "));
    }
  }
  return causes;
}

function itemCause(
  item: Item,
  decidedAt: number,
  versions: Map<string, Version[]>,
  via: string,
): Cause[] {
  if (item.retractedAt !== null) {
    const system = item.system === null ? "" : `${SOURCE_SYSTEM_NAMES[item.system]} `;
    return [
      {
        at: item.retractedAt,
        reason: `Rests on ${via}a ${system}item that was retracted on ${shortDate(item.retractedAt)}.`,
        evidence: {
          id: item.id,
          label: `A retracted ${system}item`,
          used: null,
          now: null,
          changedAt: new Date(item.retractedAt).toISOString(),
          url: null,
        },
      },
    ];
  }
  const all = versions.get(item.id) ?? [];
  const now = all[0];
  const used = all.find((version) => version.ms <= decidedAt);
  if (!item.updatedAfter || now === undefined || used === undefined) {
    return [];
  }
  // Only what the item says counts, or a move back to open. Closing or
  // finishing an item, often what the decision itself led to, does not.
  const edited = now.content !== used.content;
  const reopened = used.finished && !now.finished;
  if (!edited && !reopened) {
    return [];
  }
  // The cause is when Commons first saw the item as it is now, so a later
  // import of the same version does not undo a reaffirmation.
  const seen = all
    .filter(
      (version) =>
        version.ms > decidedAt &&
        version.content === now.content &&
        version.finished === now.finished,
    )
    .map((version) => version.at);
  const name = itemName(item);
  return [
    {
      at: Math.min(...seen),
      reason: edited
        ? `Rests on ${via}${name}, which changed on ${shortDate(now.ms)}.`
        : `Rests on ${via}${name}, which was reopened on ${shortDate(now.ms)}.`,
      evidence: {
        id: item.id,
        label: item.title === null ? name : `${name}: ${item.title}`,
        used: used?.text ?? null,
        now: now.text,
        changedAt: now.updatedAt,
        url: now.url,
      },
    },
  ];
}

function contradictedCauses(facts: Fact[]): Cause[] {
  return facts.flatMap((fact) =>
    fact.retractedAt !== null
      ? []
      : fact.contradictedBy.map((other) => ({
          at: other.at,
          reason: `A fact recorded on ${shortDate(other.at)} is marked as contradicting a fact it rests on.`,
          evidence: {
            id: fact.id,
            label: `Fact: ${fact.text ?? ""}`,
            used: fact.text,
            now: other.text,
            changedAt: new Date(other.at).toISOString(),
            url: null,
          },
        })),
  );
}

function noEvidenceCause(decidedAt: number): Cause {
  return {
    at: decidedAt,
    reason: "It rests on no recorded fact or imported item.",
    evidence: null,
  };
}

// Every fact it rests on is an agent's, with no file, URL, command, or
// imported item behind it, and it rests on no imported item itself.
function agentOnlyCauses(d: { at: number; items: Item[]; facts: Fact[] }): Cause[] {
  const facts = d.facts.filter((fact) => fact.retractedAt === null);
  const agentOnly = facts.every((fact) => fact.agent !== null && !fact.firsthand);
  if (d.items.length > 0 || facts.length === 0 || !agentOnly) {
    return [];
  }
  const first = [...facts].sort((a, b) => compareCodeUnits(a.id, b.id))[0] as Fact;
  return [
    {
      at: d.at,
      reason:
        "Every fact it rests on comes only from an agent, with no file, URL, command, or item.",
      evidence: {
        id: first.id,
        label: `Fact: ${first.text ?? ""}`,
        used: first.text,
        now: first.text,
        changedAt: null,
        url: null,
      },
    },
  ];
}

// "GitHub #9" for an issue or pull request, otherwise the system's name.
function itemName(item: Item): string {
  const system = item.system === null ? "An item" : SOURCE_SYSTEM_NAMES[item.system];
  const number = item.system === "github" ? /#(\d+)$/.exec(item.externalId ?? "") : null;
  return number === null ? system : `${system} #${number[1]}`;
}

// The statuses of an item that is finished: moving out of one is a reopening.
const FINISHED_STATUSES: ReadonlySet<string> = new Set(["done", "closed"]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A date as "Dec 10", in UTC.
function shortDate(ms: number): string {
  const date = new Date(ms);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

function itemOf(value: GraphRow): Item {
  const retractions = numbers(value.retractions);
  return {
    id: String(value.id),
    system: nullable(value.system) as SourceSystem | null,
    externalId: nullable(value.externalId),
    title: nullable(value.title),
    url: nullable(value.url),
    retractedAt: retractions.length === 0 ? null : Math.max(...retractions),
    updatedAfter: list(value.changes).length > 0,
  };
}

function factOf(value: GraphRow): Fact {
  const retractions = numbers(value.retractions);
  return {
    id: String(value.id),
    text: nullable(value.text),
    agent: nullable(value.agent),
    retractedAt: retractions.length === 0 ? null : Math.max(...retractions),
    firsthand: Number(value.firsthand) > 0,
    items: list(value.items).map(itemOf),
    contradictedBy: list(value.contradictedBy)
      .map((other) => ({ id: String(other.id), text: String(other.text), at: Number(other.at) }))
      .sort((a, b) => b.at - a.at || compareCodeUnits(a.id, b.id)),
  };
}

function list(value: unknown): GraphRow[] {
  return Array.isArray(value) ? (value as GraphRow[]) : [];
}

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.map(Number) : [];
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
