// Asks the committed sample store "why did we switch to Stripe invoices?"
// with one Cypher traversal on Relate's Node.js build, prints the rows, and
// times the query. The video's "Relate, live" shot records this run.
//
//   node video/why.mjs

import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { GRAPH_LABELS as L, RELATIONSHIPS as R } from "@commons/core";
import { Database } from "@relate/relate";

const STORE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "billing-rewrite.rl");
const CHOICE = "Use Stripe invoices, not our own PDFs";
const CYPHER =
  `MATCH p = (d:${L.decision} {choice: $choice})-[:${R.supersedes}*0..]->(old:${L.decision}) ` +
  `OPTIONAL MATCH (old)-[:${R.basedOn}]->(why) ` +
  "RETURN length(p) AS hop, old.choice AS decision, coalesce(why.title, why.text) AS why, " +
  "why.externalId AS ref ORDER BY hop";
const RUNS = 200;

const dir = mkdtempSync(join(tmpdir(), "commons-why-"));
try {
  const copy = join(dir, "billing-rewrite.rl");
  cpSync(STORE, copy, { recursive: true });
  const c = Database.open(copy).connect();
  console.log("Relate 1.5.0, Node.js build: data/billing-rewrite.rl\n");
  console.log(CYPHER.replace(" OPTIONAL", "\n  OPTIONAL").replace(" RETURN", "\n  RETURN"), "\n");
  const rows = c.query(CYPHER, { choice: CHOICE }).rows;
  /** @param {unknown} v @param {number} n */
  const cut = (v, n) => {
    const s = v === null ? "(none)" : String(v);
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  };
  for (const row of rows) {
    console.log(
      `  ${row.hop}  ${cut(row.decision, 34).padEnd(34)}  ${cut(row.ref ?? row.why, 46)}`,
    );
  }
  const ms = [];
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    c.query(CYPHER, { choice: CHOICE });
    ms.push(performance.now() - start);
  }
  ms.sort((a, b) => a - b);
  console.log(`\n${rows.length} rows. Median of ${RUNS} runs: ${ms[RUNS / 2].toFixed(2)} ms`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
