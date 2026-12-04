// Exports a Node.js store as JSON for the browser's logical import, because
// the WebAssembly build cannot open a .rl file (see RESULTS.md).

import { type Connection, CypherVector } from "@relate/relate";
import type { GraphExport } from "../gen/protocol.js";

function splitVectors(properties: Record<string, unknown>): {
  props: Record<string, unknown>;
  vectors: Record<string, number[]>;
} {
  const props: Record<string, unknown> = {};
  const vectors: Record<string, number[]> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (value instanceof CypherVector) {
      vectors[key] = value.values.map(Number);
    } else {
      props[key] = value;
    }
  }
  return { props, vectors };
}

function onlyLabel(labels: unknown): string {
  if (!Array.isArray(labels) || labels.length !== 1 || typeof labels[0] !== "string") {
    throw new Error(`the export expects one label per node, got ${JSON.stringify(labels)}`);
  }
  return labels[0];
}

export function exportGraph(connection: Connection): GraphExport {
  const nodes = connection
    .query("MATCH (n) RETURN labels(n) AS labels, elementId(n) AS eid, properties(n) AS props")
    .rows.map((row) => ({
      label: onlyLabel(row.labels),
      eid: String(row.eid),
      ...splitVectors(row.props as Record<string, unknown>),
    }));
  const relationships = connection
    .query(
      `MATCH (a)-[r]->(b)
       RETURN labels(a) AS startLabels, elementId(a) AS start, type(r) AS type,
              properties(r) AS props, labels(b) AS endLabels, elementId(b) AS end`,
    )
    .rows.map((row) => ({
      type: String(row.type),
      startLabel: onlyLabel(row.startLabels),
      start: String(row.start),
      endLabel: onlyLabel(row.endLabels),
      end: String(row.end),
      props: row.props as Record<string, unknown>,
    }));
  return { nodes, relationships };
}
