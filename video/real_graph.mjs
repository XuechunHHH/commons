// Reads every node and relationship out of the committed sample store,
// `data/billing-rewrite.rl`, through Relate's Node.js build, for the video's
// "real graph" shot. Nothing in the picture is drawn by hand: the scene lays
// out exactly what this script reads. It also marks the "why" chain and the
// impact of issue #9, from two Cypher queries on the same file.
//
//   node video/real_graph.mjs
//
// Writes video/graph.json. The store is copied to a temporary directory first,
// so the committed file is never opened for writing.

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GRAPH_LABELS as L, RELATIONSHIPS as R } from "@commons/core";
import { Database } from "@relate/relate";

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE = join(HERE, "..", "data", "billing-rewrite.rl");
const OUT = join(HERE, "graph.json");
const QUESTION_CHOICE = "Use Stripe invoices, not our own PDFs";
const WHY_ISSUE = "commons-sample/billing#9";

// The three-hop chain, with what each decision rests on (none for the oldest).
const CHAIN_CYPHER =
  `MATCH p = (d:${L.decision} {choice: $choice})-[:${R.supersedes}*0..]->(old:${L.decision}) ` +
  `OPTIONAL MATCH (old)-[:${R.basedOn}]->(why) ` +
  "RETURN length(p) AS hop, id(old) AS decision, old.choice AS choice, id(why) AS why, " +
  "coalesce(why.title, why.text) AS whyText, why.externalId AS ref ORDER BY hop";
// What points at issue #9, across sources.
const IMPACT_CYPHER =
  `MATCH (i:${L.sourceItem} {externalId: $ext})<-[r:${R.basedOn}|${R.cites}|${R.refersTo}]-(x) ` +
  "RETURN id(i) AS issue, id(x) AS node, type(r) AS rel, labels(x)[0] AS label, " +
  "coalesce(x.choice, x.text, x.title) AS name, x.state AS state";

const dir = mkdtempSync(join(tmpdir(), "commons-graph-"));
try {
  const copy = join(dir, "billing-rewrite.rl");
  cpSync(STORE, copy, { recursive: true });
  const c = Database.open(copy).connect();
  /** @param {string} cypher @param {object} [params] */
  const rows = (cypher, params = {}) => c.query(cypher, params).rows;
  const nodes = rows(
    "MATCH (n) RETURN id(n) AS id, labels(n)[0] AS label, n.system AS system, " +
      "coalesce(n.choice, n.title, n.text, n.name, n.kind) AS name",
  ).map((row) => ({
    id: Number(row.id),
    label: String(row.label),
    system: row.system === null ? null : String(row.system),
    name: row.name === null ? null : String(row.name),
  }));
  const rels = rows("MATCH (a)-[r]->(b) RETURN id(a) AS a, id(b) AS b, type(r) AS type").map(
    (row) => ({
      a: Number(row.a),
      b: Number(row.b),
      type: String(row.type),
    }),
  );
  const chain = rows(CHAIN_CYPHER, { choice: QUESTION_CHOICE }).map((row) => ({
    hop: Number(row.hop),
    decision: Number(row.decision),
    choice: String(row.choice),
    why: row.why === null ? null : Number(row.why),
    whyText: row.whyText === null ? null : String(row.whyText),
    ref: row.ref === null ? null : String(row.ref),
  }));
  const impact = rows(IMPACT_CYPHER, { ext: WHY_ISSUE }).map((row) => ({
    issue: Number(row.issue),
    node: Number(row.node),
    rel: String(row.rel),
    label: String(row.label),
    name: String(row.name),
    state: row.state === null ? null : String(row.state),
  }));
  /** @type {Record<string, number>} */
  const labels = {};
  for (const n of nodes) labels[n.label] = (labels[n.label] ?? 0) + 1;
  const graph = {
    store: "data/billing-rewrite.rl",
    runtime: "Relate 1.5.0, Node.js build",
    nodes,
    rels,
    labels,
    chain,
    chainCypher: CHAIN_CYPHER,
    impact,
    impactCypher: IMPACT_CYPHER,
  };
  writeFileSync(OUT, `${JSON.stringify(graph)}\n`);
  console.log(
    `wrote ${OUT}: ${nodes.length} nodes, ${rels.length} relationships, ${chain.length} chain rows, ${impact.length} impact rows`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
