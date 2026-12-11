// Reads every number and name the video shows from the committed sample
// store, `data/billing-rewrite.rl`, through Relate's Node.js build, and
// measures the "why" traversal on it. Writes `video/facts.json`, which
// `video/presentation.py` reads and checks against the narration before it
// renders.
//
//   npm run build -w packages/core   (once, for @commons/core's dist)
//   node video/facts.mjs
//
// The store is copied to a temporary directory first, so the committed file
// is never opened for writing.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  eventId,
  GRAPH_LABELS as L,
  RELATIONSHIPS as R,
  relateNodeStore,
  SOURCE_KINDS,
} from "@commons/core";
import { CHECK_DECISIONS } from "@commons/core/queries";
import { sourceEntityId } from "@commons/core/sources";
import { check } from "@commons/core/tools";
import { Database } from "@relate/relate";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
// The paths apps/web/scripts/build-sample.ts writes (SAMPLE_EVENTS_PATH and
// SAMPLE_STORE_PATH). That module builds the sample when imported, so the
// paths are repeated here.
const EVENTS = join(ROOT, "data", "sample-events.json");
const STORE = join(ROOT, "data", "billing-rewrite.rl");
const OUT = join(HERE, "facts.json");
// The query the check beat shows, as committed.
const CHECK_QUERY_FILE = join(ROOT, "packages", "core", "src", "queries", "check-decisions.cypher");

// The decision the video asks about, and the issue it shows twice.
const QUESTION_CHOICE = "Use Stripe invoices, not our own PDFs";
const WHY_ISSUE = "commons-sample/billing#9";

// The traversal the video shows and times: back along SUPERSEDES from the
// newest decision, then BASED_ON to what each decision rests on.
const WHY_CYPHER =
  `MATCH (d:${L.decision} {choice: $choice})-[:${R.supersedes}*0..]->(old:${L.decision})` +
  `-[:${R.basedOn}]->(why) RETURN old.choice AS decision, labels(why) AS kind, ` +
  "coalesce(why.title, why.text) AS why, why.externalId AS ref";

// Timed runs of the traversal, after warm-up runs that are not counted.
const WARMUP_RUNS = 20;
const TIMED_RUNS = 200;

/**
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {{ query: (cypher: string, params?: object) => { rows: Record<string, unknown>[] } }} c
 * @param {string} cypher
 * @param {object} [params]
 * @returns {Record<string, any>[]}
 */
function rows(c, cypher, params = {}) {
  return c.query(cypher, params).rows;
}

async function main() {
  /** @type {{ project: { id: string }, events: { kind: string, author: string, agent?: string, body: Record<string, any> }[] }} */
  const sample = JSON.parse(readFileSync(EVENTS, "utf8"));
  const project = sample.project.id;

  const dir = mkdtempSync(join(tmpdir(), "commons-video-"));
  const copy = join(dir, "billing-rewrite.rl");
  cpSync(STORE, copy, { recursive: true });
  try {
    const db = Database.open(copy);
    const c = db.connect();

    /** @param {string} label */
    const count = (label) => Number(rows(c, `MATCH (n:${label}) RETURN count(n) AS n`)[0].n);
    const sources = Object.fromEntries(
      rows(
        c,
        `MATCH (s:${L.sourceItem}) WHERE s.system IS NOT NULL RETURN s.system AS system, count(s) AS n`,
      ).map((row) => [row.system, Number(row.n)]),
    );

    // The why chain, in order: the newest decision, then each it replaced.
    const chain = rows(
      c,
      `MATCH p = (d:${L.decision} {choice: $choice})-[:${R.supersedes}*0..]->(old:${L.decision}) ` +
        "RETURN old.choice AS choice, length(p) AS hops ORDER BY hops",
      { choice: QUESTION_CHOICE },
    ).map((row) => ({ choice: String(row.choice), hops: Number(row.hops) }));
    const why = rows(c, WHY_CYPHER, { choice: QUESTION_CHOICE }).map((row) => ({
      decision: String(row.decision),
      kind: String(row.kind[0]),
      why: String(row.why),
      ref: row.ref === null ? null : String(row.ref),
    }));

    // The issue node: its ID is derived, not taken from the first import.
    const issue = rows(
      c,
      `MATCH (s:${L.sourceItem} {system: 'github', externalId: $ext}) RETURN s.id AS id, s.title AS title`,
      { ext: WHY_ISSUE },
    );
    const derivedId = await sourceEntityId(project, "github", WHY_ISSUE);

    // The decision's own event, and its ID as the projector computes it.
    const decisionIndex = sample.events.findIndex(
      (event) => event.kind === "DecisionMade" && event.body.choice === QUESTION_CHOICE,
    );
    const decisionEvent = sample.events[decisionIndex];
    const decisionNode = rows(c, `MATCH (d:${L.decision} {choice: $choice}) RETURN d.id AS id`, {
      choice: QUESTION_CHOICE,
    });
    // The events around it, as the timeline shows them: who wrote each one.
    const timeline = sample.events
      .slice(decisionIndex - 4, decisionIndex + 5)
      .map((event) => ({ kind: event.kind, actor: event.agent ?? event.author }));

    // The rest of the slice of the graph the video draws: the task a chain
    // fact was learned in, and a fact that cites a Notion row in a page.
    const learned = rows(
      c,
      `MATCH (d:${L.decision} {choice: $choice})-[:${R.basedOn}]->(f:${L.fact})` +
        `-[:${R.learnedWhile}]->(t:${L.task}) RETURN f.text AS fact, t.title AS task`,
      { choice: QUESTION_CHOICE },
    );
    const cited = rows(
      c,
      `MATCH (f:${L.fact})-[:${R.cites}]->(r:${L.sourceItem} {system: 'notion'})-[:${R.in}]->` +
        `(p:${L.sourceItem}) RETURN f.text AS fact, r.title AS row, r.type AS rowType, ` +
        "p.title AS page, p.type AS pageType",
    );
    const notion = rows(
      c,
      `MATCH (s:${L.sourceItem} {system: 'notion'}) RETURN s.title AS title, s.type AS type ORDER BY title`,
    ).map((row) => ({ title: String(row.title), type: String(row.type) }));

    // The timing: the same traversal the video shows, on this file.
    for (let i = 0; i < WARMUP_RUNS; i++) {
      rows(c, WHY_CYPHER, { choice: QUESTION_CHOICE });
    }
    const ms = [];
    for (let i = 0; i < TIMED_RUNS; i++) {
      const start = performance.now();
      rows(c, WHY_CYPHER, { choice: QUESTION_CHOICE });
      ms.push(performance.now() - start);
    }

    /** @type {Record<string, number>} */
    const agents = {};
    for (const event of sample.events) {
      if (event.agent !== undefined) {
        agents[event.agent] = (agents[event.agent] ?? 0) + 1;
      }
    }

    // The check call the video shows: every current decision, on the same file. Its flags, and the
    // whole call timed, its Cypher queries and the flags it builds, after warm-up runs.
    const store = relateNodeStore(c);
    const checked = await check(store);
    for (let i = 0; i < WARMUP_RUNS; i++) await check(store);
    const checkMs = [];
    for (let i = 0; i < TIMED_RUNS; i++) {
      const start = performance.now();
      await check(store);
      checkMs.push(performance.now() - start);
    }

    // The check query alone, the one the video shows, with the parameters `check` passes it.
    const checkParams = {
      at: Number.MAX_SAFE_INTEGER,
      decision: null,
      task: null,
      firsthand: SOURCE_KINDS.filter((kind) => kind !== "other"),
    };
    for (let i = 0; i < WARMUP_RUNS; i++) rows(c, CHECK_DECISIONS, checkParams);
    const queryMs = [];
    for (let i = 0; i < TIMED_RUNS; i++) {
      const start = performance.now();
      rows(c, CHECK_DECISIONS, checkParams);
      queryMs.push(performance.now() - start);
    }
    const queryText = readFileSync(CHECK_QUERY_FILE, "utf8");

    const facts = {
      measuredAt: new Date().toISOString(),
      project,
      events: sample.events.length,
      members: [...new Set(sample.events.map((event) => event.author))].sort(),
      agents,
      nodes: {
        events: count(L.event),
        decisions: count(L.decision),
        facts: count(L.fact),
        tasks: count(L.task),
        sourceItems: count(L.sourceItem),
      },
      sources,
      relationships: {
        supersedes: R.supersedes,
        basedOn: R.basedOn,
        source: R.cites,
        in: R.in,
        sourcedFrom: R.sourcedFrom,
        learnedWhile: R.learnedWhile,
      },
      question: QUESTION_CHOICE,
      decisionEvent: {
        kind: decisionEvent.kind,
        author: decisionEvent.author,
        agent: decisionEvent.agent ?? null,
        hlc: String(/** @type {Record<string, unknown>} */ (decisionEvent).hlc),
        id: await eventId(/** @type {any} */ (decisionEvent)),
        nodeId: decisionNode.length === 1 ? String(decisionNode[0].id) : null,
      },
      timeline,
      learned: learned.map((row) => ({ fact: String(row.fact), task: String(row.task) })),
      cited: cited.map((row) => ({
        fact: String(row.fact),
        row: String(row.row),
        rowType: String(row.rowType),
        page: String(row.page),
        pageType: String(row.pageType),
      })),
      notion,
      chain,
      why,
      cypher: WHY_CYPHER,
      issue: {
        ext: WHY_ISSUE,
        title: issue.length === 1 ? String(issue[0].title) : null,
        nodes: issue.length,
        id: issue.length === 1 ? String(issue[0].id) : null,
        derivedId,
      },
      check: {
        decisions: checked.decisions,
        flags: checked.flags.map((flag) => ({
          kind: flag.kind,
          reason: flag.reason,
          choice: flag.decision.choice,
          evidence: flag.evidence,
        })),
        runs: TIMED_RUNS,
        medianMs: median(checkMs),
      },
      checkQuery: {
        file: "packages/core/src/queries/check-decisions.cypher",
        cypher: queryText,
        sameAsBuilt:
          queryText
            .split("\n")
            .filter((line) => !line.startsWith("//"))
            .join(" ")
            .trim() === CHECK_DECISIONS,
        decisions: rows(c, CHECK_DECISIONS, checkParams).length,
        runs: TIMED_RUNS,
        medianMs: median(queryMs),
      },
      traversal: {
        runtime: "Relate 1.5.0, Node.js build",
        runs: TIMED_RUNS,
        medianMs: median(ms),
        rows: why.length,
      },
    };
    writeFileSync(OUT, `${JSON.stringify(facts, null, 2)}\n`);
    console.log(
      `wrote ${OUT}: ${facts.events} events, ${chain.length} decisions in the chain, ` +
        `traversal median ${facts.traversal.medianMs.toFixed(3)} ms over ${TIMED_RUNS} runs`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
