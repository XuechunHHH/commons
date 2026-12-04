// The Cypher that builds the graph from events and the queries Commons needs.
// Node.js and the WebAssembly build run exactly the same statements.

import {
  type BenchEvent,
  EMBEDDING_DIMENSIONS,
  ENTITY_COUNT,
  entityName,
  type ProjectSummary,
} from "./generator.js";

export interface Statement {
  cypher: string;
  params: Record<string, unknown>;
}

/** The vector index the search query uses. */
export const FACT_EMBEDDING_INDEX = "fact_embedding";

/**
 * Events per write batch. Relate's Node.js build refuses a parameter set over
 * 16 MiB, and 1,000 events (about 600 embeddings) stay well below it.
 */
export const WRITE_BATCH_EVENTS = 1_000;

export const SCHEMA_STATEMENTS: readonly string[] = [
  "CREATE CONSTRAINT event_id IF NOT EXISTS FOR (e:Event) REQUIRE e.id IS UNIQUE",
  "CREATE CONSTRAINT member_key IF NOT EXISTS FOR (m:Member) REQUIRE m.key IS UNIQUE",
  "CREATE CONSTRAINT entity_name IF NOT EXISTS FOR (e:Entity) REQUIRE e.name IS UNIQUE",
  "CREATE CONSTRAINT fact_id IF NOT EXISTS FOR (f:Fact) REQUIRE f.id IS UNIQUE",
  "CREATE CONSTRAINT decision_id IF NOT EXISTS FOR (d:Decision) REQUIRE d.id IS UNIQUE",
  "CREATE CONSTRAINT work_item_id IF NOT EXISTS FOR (w:WorkItem) REQUIRE w.id IS UNIQUE",
  "CREATE CONSTRAINT task_id IF NOT EXISTS FOR (t:Task) REQUIRE t.id IS UNIQUE",
  "CREATE INDEX fact_at IF NOT EXISTS FOR (f:Fact) ON (f.at)",
  "CREATE INDEX decision_at IF NOT EXISTS FOR (d:Decision) ON (d.at)",
  `CREATE VECTOR INDEX ${FACT_EMBEDDING_INDEX} IF NOT EXISTS FOR (f:Fact) ON f.embedding OPTIONS {indexConfig: {\`vector.dimensions\`: ${EMBEDDING_DIMENSIONS}, \`vector.similarity_function\`: 'cosine'}}`,
];

export function setupStatements(): Statement[] {
  const names: string[] = [];
  for (let i = 0; i < ENTITY_COUNT; i++) {
    names.push(entityName(i));
  }
  return [
    ...SCHEMA_STATEMENTS.map((cypher) => ({ cypher, params: {} })),
    { cypher: "UNWIND $names AS name CREATE (:Entity {name: name})", params: { names } },
  ];
}

type Of<K extends BenchEvent["kind"]> = Extract<BenchEvent, { kind: K }>;

function only<K extends BenchEvent["kind"]>(batch: readonly BenchEvent[], kind: K): Of<K>[] {
  return batch.filter((event): event is Of<K> => event.kind === kind);
}

/**
 * The statements that apply one batch of events: nodes first, then the edges
 * between them, then the updates, so every MATCH finds what it needs.
 */
export function batchStatements(batch: readonly BenchEvent[]): Statement[] {
  const statements: Statement[] = [];
  const add = (cypher: string, rows: readonly object[]): void => {
    if (rows.length > 0) {
      statements.push({ cypher, params: { rows } });
    }
  };

  // Each event is also kept as a node: the product keeps its signed events.
  add(
    "UNWIND $rows AS r CREATE (:Event {id: r.id, kind: r.kind, at: r.at, author: r.author})",
    batch.map((event) => ({ id: event.id, kind: event.kind, at: event.at, author: event.author })),
  );
  add(
    "UNWIND $rows AS r CREATE (:Member {key: r.key, name: r.name})",
    only(batch, "MemberJoined").map((event) => ({ key: event.key, name: event.name })),
  );
  add(
    `UNWIND $rows AS r
     MATCH (m:Member {key: r.author}), (e:Entity {name: r.about})
     CREATE (f:Fact {id: r.fact, text: r.text, scope: r.scope, at: r.at})
     SET f.embedding = vector(r.embedding, ${EMBEDDING_DIMENSIONS}, FLOAT32)
     CREATE (f)-[:BY]->(m), (f)-[:ABOUT]->(e),
            (f)-[:SOURCED_FROM]->(:Source {kind: r.sourceKind, ref: r.sourceRef})`,
    only(batch, "FactAdded").map((event) => ({
      fact: event.fact,
      text: event.text,
      scope: event.scope,
      at: event.at,
      author: event.author,
      about: event.about,
      sourceKind: event.sourceKind,
      sourceRef: event.sourceRef,
      embedding: event.embedding,
    })),
  );
  const decisions = only(batch, "DecisionMade");
  add(
    `UNWIND $rows AS r
     MATCH (m:Member {key: r.author})
     CREATE (d:Decision {id: r.decision, choice: r.choice, reason: r.reason, at: r.at})-[:BY]->(m)`,
    decisions.map((event) => ({
      decision: event.decision,
      choice: event.choice,
      reason: event.reason,
      at: event.at,
      author: event.author,
    })),
  );
  add(
    "UNWIND $rows AS r CREATE (:WorkItem {id: r.workItem, title: r.title, status: 'open', opened: r.at})",
    only(batch, "WorkItemOpened").map((event) => ({
      workItem: event.workItem,
      title: event.title,
      at: event.at,
    })),
  );
  add(
    `UNWIND $rows AS r
     MATCH (w:WorkItem {id: r.workItem})
     CREATE (w)-[:HAS]->(:Task {id: r.task, title: r.title, status: 'todo'})`,
    only(batch, "TaskCreated").map((event) => ({
      task: event.task,
      workItem: event.workItem,
      title: event.title,
    })),
  );
  add(
    `UNWIND $rows AS r
     MATCH (new:Decision {id: r.decision}), (old:Decision {id: r.supersedes})
     CREATE (new)-[:SUPERSEDES]->(old)`,
    decisions
      .filter((event) => event.supersedes !== null)
      .map((event) => ({ decision: event.decision, supersedes: event.supersedes })),
  );
  add(
    `UNWIND $rows AS r
     MATCH (d:Decision {id: r.decision}), (f:Fact {id: r.fact})
     CREATE (d)-[:BASED_ON]->(f)`,
    decisions.flatMap((event) => event.basedOn.map((fact) => ({ decision: event.decision, fact }))),
  );
  add(
    `UNWIND $rows AS r
     MATCH (w:WorkItem {id: r.workItem}), (d:Decision {id: r.decision})
     CREATE (w)-[:DECIDED]->(d)`,
    decisions
      .filter((event) => event.workItem !== null)
      .map((event) => ({ decision: event.decision, workItem: event.workItem })),
  );
  add(
    "UNWIND $rows AS r MATCH (w:WorkItem {id: r.workItem}) SET w.status = 'closed', w.closed = r.at",
    only(batch, "WorkItemClosed").map((event) => ({ workItem: event.workItem, at: event.at })),
  );
  add(
    "UNWIND $rows AS r MATCH (t:Task {id: r.task}) SET t.status = r.status",
    only(batch, "TaskStatusChanged").map((event) => ({ task: event.task, status: event.status })),
  );
  add(
    `UNWIND $rows AS r
     MATCH (t:Task {id: r.task}), (m:Member {key: r.author})
     CREATE (t)-[:CLAIMED_BY {until: r.until}]->(m)`,
    only(batch, "Claimed").map((event) => ({
      task: event.task,
      author: event.author,
      until: event.until,
    })),
  );
  return statements;
}

/** Hops in the SUPERSEDES chain query: the long chain plus some room. */
export const CHAIN_QUERY_MAX_HOPS = 60;

/** Results the vector search returns. */
export const VECTOR_TOP_K = 10;

export interface NamedQuery {
  name: string;
  description: string;
  statement: Statement;
}

/** The queries Commons needs, with parameters taken from the generated project. */
export function benchQueries(summary: ProjectSummary, queryVector: number[]): NamedQuery[] {
  return [
    {
      name: "supersedesChain",
      description: `Follow SUPERSEDES from the newest decision to the first (${summary.longChainDecisions - 1} hops), with each decision's facts`,
      statement: {
        cypher: `MATCH p = (head:Decision {id: $head})-[:SUPERSEDES*0..${CHAIN_QUERY_MAX_HOPS}]->(d:Decision)
                 WHERE NOT (d)-[:SUPERSEDES]->()
                 UNWIND nodes(p) AS step
                 OPTIONAL MATCH (step)-[:BASED_ON]->(f:Fact)
                 RETURN step.id AS decision, step.at AS at, step.reason AS reason, collect(f.id) AS facts`,
        params: { head: summary.longChainHead },
      },
    },
    {
      name: "decisionsAsOf",
      description:
        "Decisions that were current at the project's midpoint (the time slider), with OPTIONAL MATCH",
      statement: {
        cypher: `MATCH (d:Decision) WHERE d.at <= $asOf
                 OPTIONAL MATCH (d)<-[:SUPERSEDES]-(n:Decision)
                 WITH d, min(n.at) AS replacedAt
                 WHERE replacedAt IS NULL OR replacedAt > $asOf
                 RETURN count(d) AS current`,
        params: { asOf: summary.midpointAt },
      },
    },
    {
      name: "decisionsAsOfNotExists",
      description: "The same time-slider query written with NOT EXISTS, for comparison",
      statement: {
        cypher: `MATCH (d:Decision) WHERE d.at <= $asOf
                 AND NOT EXISTS { MATCH (d)<-[:SUPERSEDES]-(n:Decision) WHERE n.at <= $asOf }
                 RETURN count(d) AS current`,
        params: { asOf: summary.midpointAt },
      },
    },
    {
      name: "factsAboutAsOf",
      description: "The 20 newest facts about one entity as of the midpoint",
      statement: {
        cypher: `MATCH (:Entity {name: $entity})<-[:ABOUT]-(f:Fact) WHERE f.at <= $asOf
                 RETURN f.id AS fact, f.at AS at ORDER BY at DESC LIMIT 20`,
        params: { entity: entityName(0), asOf: summary.midpointAt },
      },
    },
    {
      name: "vectorSearchWithTraversal",
      description: `Top ${VECTOR_TOP_K} facts by vector similarity, then each fact's author and the decisions based on it`,
      statement: {
        cypher: `CALL db.index.vector.queryNodes('${FACT_EMBEDDING_INDEX}', ${VECTOR_TOP_K}, $q) YIELD node AS f, score
                 MATCH (f)-[:BY]->(m:Member)
                 OPTIONAL MATCH (d:Decision)-[:BASED_ON]->(f)
                 RETURN f.id AS fact, score, m.name AS author, collect(d.id) AS decisions`,
        params: { q: queryVector },
      },
    },
  ];
}

/** The per-project query behind the all-projects page. */
export const PROJECT_OVERVIEW: Statement = {
  cypher: `MATCH (w:WorkItem)
           WITH count(w) AS workItems, sum(CASE WHEN w.status = 'open' THEN 1 ELSE 0 END) AS openWorkItems
           OPTIONAL MATCH (:WorkItem {status: 'closed'})-[:HAS]->(t:Task) WHERE t.status <> 'done'
           WITH workItems, openWorkItems, count(t) AS leftBehind
           OPTIONAL MATCH (d:Decision) WHERE NOT (d)<-[:SUPERSEDES]-()
           RETURN workItems, openWorkItems, leftBehind, count(d) AS currentDecisions`,
  params: {},
};

/** Counts that check a store holds what was written. */
export const COUNT_NODES: Statement = {
  cypher: "MATCH (n) RETURN count(n) AS nodes",
  params: {},
};

export const COUNT_RELATIONSHIPS: Statement = {
  cypher: "MATCH ()-[r]->() RETURN count(r) AS relationships",
  params: {},
};
