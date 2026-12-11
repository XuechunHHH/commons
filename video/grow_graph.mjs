// Replays the sample's events one at a time into a fresh Relate store, the way
// apps/web/scripts/build-sample.ts builds data/billing-rewrite.rl, and records
// what each event added to the graph: its new nodes and relationships. The
// video's "the memory grows" shot draws exactly these steps. At the end, the
// replayed graph must have the same counts as the committed file.
//
//   node video/grow_graph.mjs
//
// Writes video/grow.json.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Projector, relateNodeStore } from "@commons/core";
import { Database } from "@relate/relate";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const sample = JSON.parse(readFileSync(join(ROOT, "data", "sample-events.json"), "utf8"));

/** Every node, by element ID, and every relationship, in a store. */
function graphOf(c) {
  const nodes = c.query(
    "MATCH (n) RETURN elementId(n) AS id, labels(n)[0] AS label, n.system AS system",
  ).rows;
  const rels = c.query(
    "MATCH (a)-[r]->(b) RETURN elementId(a) AS a, elementId(b) AS b, type(r) AS type",
  ).rows;
  return { nodes, rels };
}

const dir = mkdtempSync(join(tmpdir(), "commons-grow-"));
try {
  const db = Database.open(join(dir, "grow.rl"));
  const c = db.connect();
  const store = relateNodeStore(c);
  const projector = await Projector.open(store, {
    project: sample.project.id,
    creator: sample.project.creator,
  });
  // Opening the projector writes its own nodes; they are step 0.
  let seenNodes = new Set();
  let seenRels = new Set();
  const steps = [];
  const record = (event) => {
    const g = graphOf(c);
    const nodes = g.nodes.filter((n) => !seenNodes.has(n.id));
    const rels = g.rels.filter((r) => !seenRels.has(`${r.a}|${r.type}|${r.b}`));
    seenNodes = new Set(g.nodes.map((n) => n.id));
    seenRels = new Set(g.rels.map((r) => `${r.a}|${r.type}|${r.b}`));
    steps.push({
      kind: event?.kind ?? null,
      actor: event ? (event.agent ?? event.author) : null,
      nodes: nodes.map((n) => ({ id: n.id, label: n.label, system: n.system ?? null })),
      rels: rels.map((r) => ({ a: r.a, b: r.b, type: r.type })),
      totals: { events: steps.length, nodes: g.nodes.length, rels: g.rels.length },
    });
  };
  record(null);
  for (const event of sample.events) {
    const { outcomes } = await projector.apply([event]);
    if (outcomes[0].status !== "applied") throw new Error(`event ${event.kind} was not applied`);
    record(event);
  }
  // The same counts as the committed file.
  const copy = join(dir, "committed.rl");
  cpSync(join(ROOT, "data", "billing-rewrite.rl"), copy, { recursive: true });
  const committed = graphOf(Database.open(copy).connect());
  const last = steps.at(-1).totals;
  // build-sample.ts sets the project's name and goal after the events, which adds no node.
  if (committed.nodes.length !== last.nodes || committed.rels.length !== last.rels) {
    throw new Error(
      `the replay has ${last.nodes} nodes and ${last.rels} relationships; the committed file has ${committed.nodes.length} and ${committed.rels.length}`,
    );
  }
  // The scene ends on someone opening the committed file, the way data/README.md shows, and this
  // query's real answer.
  const query = "MATCH (n) RETURN count(n) AS n";
  const opened = Database.open(join(ROOT, "data", "billing-rewrite.rl"), { readOnly: true })
    .connect()
    .query(query).rows;
  if (opened[0].n !== last.nodes)
    throw new Error(`the committed file answers ${JSON.stringify(opened)}`);
  writeFileSync(
    join(HERE, "grow.json"),
    `${JSON.stringify({ store: "data/billing-rewrite.rl", query, opened, steps })}\n`,
  );
  console.log(
    `wrote video/grow.json: ${sample.events.length} events, ${last.nodes} nodes, ${last.rels} relationships`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
