// "Ask the project": vector search over facts and decisions, then a graph
// traversal that follows SUPERSEDES from the newest decision back to the
// first, with the facts each one was BASED_ON and their sources. Both steps
// run as Cypher in the project's own Relate store. Without the embedding
// model, the search step matches keywords instead and says so.

import {
  GRAPH_LABELS,
  type GraphStore,
  type SourceItemType,
  type SourceSystem,
  visibleNode,
} from "@commons/core";
import { SOURCE_SYSTEM_NAMES, SOURCE_TYPE_NAMES, sourceItemText } from "@commons/core/sources";
import { headOf } from "@commons/core/tools";
import type { AskResult, FactCard, SourceItemHit } from "../shared/protocol";
import { chainFromHead } from "./chain";
import { EMBEDDING_DIMENSIONS, type Embedder } from "./embedder";
import type { ProjectGraph } from "./project";
import { retryOutdated } from "./project";

/** The vector index over fact embeddings. */
export const FACT_INDEX = "fact_embedding";

/** The vector index over decision embeddings. */
export const DECISION_INDEX = "decision_embedding";

/** The vector index over source item embeddings: each item's title and excerpt (LLD-10). */
export const SOURCE_ITEM_INDEX = "source_item_embedding";

// The label each vector index covers.
const INDEX_LABELS = {
  [FACT_INDEX]: GRAPH_LABELS.fact,
  [DECISION_INDEX]: GRAPH_LABELS.decision,
  [SOURCE_ITEM_INDEX]: GRAPH_LABELS.sourceItem,
} as const;

/** How many nearest neighbours each search returns. */
export const SEARCH_TOP_K = 8;

/** How many imported items an answer shows. */
export const MAX_ITEM_HITS = 4;

/** A related fact or imported item is shown only above this cosine similarity. */
export const MIN_FACT_SCORE = 0.3;

/**
 * A related fact is shown only within this cosine distance of the question's
 * best match. With all-MiniLM-L6-v2, scores shift with the question: on the
 * sample, an unrelated fact scores 0.525 for "Why did we switch to Stripe
 * invoices?", while the right fact scores 0.43 for "Why do we store money as
 * cents?". So the cutoff follows the best match rather than one number.
 */
export const RELATED_FACT_MARGIN = 0.15;

/** A decision anchors the answer only above this cosine similarity. */
export const MIN_DECISION_SCORE = 0.3;

/**
 * How long an `ask` with `wait` waits for the embedding model before it
 * answers by keywords and says so. The model is 23 MB: on the hosted site at
 * about 210 KB/s it took 109 s to download, and Ask must not wait for that.
 */
export const SEMANTIC_WAIT_MS = 20_000;

/** The note on an exact-match answer while the model is still loading. */
export const SEMANTIC_LOADING_NOTE = "Exact match. Semantic search is loading.";

/** The note on an exact-match answer when the model took longer than SEMANTIC_WAIT_MS. */
export const SEMANTIC_TIMEOUT_NOTE =
  "Exact match. Semantic search took too long to load, so this answer matches keywords.";

/** An embedder that answers by keywords now, with `note` saying why. */
export function keywordsOnly(note: string): Embedder {
  return { ready: async () => ({ available: false, note }), embed: async () => null };
}

/** The statements that create the vector indexes. Safe to run again. */
export const VECTOR_INDEX_STATEMENTS = Object.entries(INDEX_LABELS).map(([index, label]) => {
  return (
    `CREATE VECTOR INDEX ${index} IF NOT EXISTS FOR (n:${label}) ON n.embedding ` +
    `OPTIONS {indexConfig: {\`vector.dimensions\`: ${EMBEDDING_DIMENSIONS}, \`vector.similarity_function\`: 'cosine'}}`
  );
});

/** The text a decision is embedded from. */
export function decisionText(choice: string, reason: string): string {
  return `${choice}. ${reason}`;
}

/**
 * Computes embeddings for facts, decisions, and source items that have none,
 * and stores them on the nodes. A source item is embedded from its title
 * and excerpt, and again whenever a newer version wins. Returns how many it embedded. Does nothing without a
 * model. A node the model fails on is marked `embeddingFailed` and skipped
 * from then on, so one bad node never fails the writes after it; it is
 * found by keywords only.
 */
export async function embedMissing(store: GraphStore, embedder: Embedder): Promise<number> {
  if (!(await embedder.ready()).available) {
    return 0;
  }
  const rows = await store.run(
    `MATCH (n) WHERE (n:${GRAPH_LABELS.fact} OR n:${GRAPH_LABELS.decision} OR n:${GRAPH_LABELS.sourceItem}) ` +
      "AND n.embedding IS NULL AND n.author IS NOT NULL " +
      "AND n.retracted IS NULL AND n.embeddingFailed IS NULL " +
      "RETURN n.id AS id, labels(n) AS labels, n.text AS text, n.choice AS choice, n.reason AS reason, " +
      "n.title AS title, n.excerpt AS excerpt",
  );
  let count = 0;
  for (const row of rows) {
    const labels = row.labels as string[];
    const label = labels.includes(GRAPH_LABELS.fact)
      ? GRAPH_LABELS.fact
      : labels.includes(GRAPH_LABELS.decision)
        ? GRAPH_LABELS.decision
        : GRAPH_LABELS.sourceItem;
    const input =
      label === GRAPH_LABELS.fact
        ? String(row.text)
        : label === GRAPH_LABELS.decision
          ? decisionText(String(row.choice), String(row.reason))
          : sourceItemText(
              String(row.title),
              row.excerpt === null || row.excerpt === undefined ? null : String(row.excerpt),
            );
    let vector: number[] | null;
    try {
      vector = await embedder.embed(input);
    } catch {
      await retryOutdated(() =>
        store.run(`MATCH (n:${label} {id: $id}) SET n.embeddingFailed = true`, {
          id: String(row.id),
        }),
      );
      continue;
    }
    if (vector === null) {
      break;
    }
    await retryOutdated(() =>
      store.run(
        `MATCH (n:${label} {id: $id}) SET n.embedding = vector($v, ${EMBEDDING_DIMENSIONS}, FLOAT32)`,
        { id: String(row.id), v: vector },
      ),
    );
    count++;
  }
  return count;
}

const STOPWORDS = new Set(
  "a an and are as at be by did do does for from had has have how i in is it its of on or our so that the this to was we were what when where which who why will with you".split(
    " ",
  ),
);

/** Lowercase word stems, without stopwords: a crude stem that drops common endings. */
export function keywords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((word) => !STOPWORDS.has(word))
    .map((word) => word.replace(/(ing|ed|es|s)$/, "") || word);
}

function keywordScore(query: string[], text: string): number {
  if (query.length === 0) {
    return 0;
  }
  const words = new Set(keywords(text));
  const hits = query.filter((word) => words.has(word)).length;
  return hits / query.length;
}

type Hit = { id: string; score: number };

async function vectorSearch(store: GraphStore, index: string, vector: number[]): Promise<Hit[]> {
  const rows = await store.run(
    `CALL db.index.vector.queryNodes('${index}', ${SEARCH_TOP_K}, $q) YIELD node, score ` +
      "WHERE node.author IS NOT NULL AND node.retracted IS NULL " +
      "RETURN node.id AS id, score",
    { q: vector },
  );
  return rows.map((row) => ({ id: String(row.id), score: Number(row.score) }));
}

// The visible imported items that match the question: by meaning when there
// is a vector, otherwise by keywords in the title and excerpt.
async function searchSourceItems(
  store: GraphStore,
  vector: number[] | null,
  question: string,
): Promise<SourceItemHit[]> {
  let hits: Hit[];
  if (vector !== null) {
    hits = (await vectorSearch(store, SOURCE_ITEM_INDEX, vector)).filter(
      (hit) => hit.score >= MIN_FACT_SCORE,
    );
  } else {
    const query = keywords(question);
    const rows = await store.run(
      `MATCH (n:${GRAPH_LABELS.sourceItem}) WHERE ${visibleNode("n")} ` +
        "RETURN n.id AS id, n.title AS title, n.excerpt AS excerpt",
    );
    hits = rows
      .map((row) => ({
        id: String(row.id),
        score: keywordScore(
          query,
          sourceItemText(
            String(row.title),
            row.excerpt === null || row.excerpt === undefined ? null : String(row.excerpt),
          ),
        ),
      }))
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score);
  }
  hits = hits.slice(0, MAX_ITEM_HITS);
  if (hits.length === 0) {
    return [];
  }
  const rows = await store.run(
    `MATCH (n:${GRAPH_LABELS.sourceItem}) WHERE n.id IN $ids AND ${visibleNode("n")} ` +
      "RETURN n.id AS id, n.system AS system, n.type AS type, n.title AS title, " +
      "n.status AS status, n.url AS url",
    { ids: hits.map((hit) => hit.id) },
  );
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  return hits.flatMap((hit) => {
    const row = byId.get(hit.id);
    return row === undefined
      ? []
      : [
          {
            id: hit.id,
            system: SOURCE_SYSTEM_NAMES[String(row.system) as SourceSystem],
            type: SOURCE_TYPE_NAMES[String(row.type) as SourceItemType],
            origin: String(row.system) as SourceSystem,
            itemType: String(row.type) as SourceItemType,
            title: String(row.title),
            status: String(row.status),
            url: typeof row.url === "string" ? row.url : null,
            score: hit.score,
          },
        ];
  });
}

/** Answers a question about one project. */
export async function askProject(
  store: GraphStore,
  graph: ProjectGraph,
  embedder: Embedder,
  question: string,
): Promise<AskResult> {
  const status = await embedder.ready();
  let embedMs: number | null = null;
  let factHits: Hit[];
  let decisionHits: Hit[];
  let vector: number[] | null = null;
  if (status.available) {
    const embedStart = performance.now();
    try {
      vector = await embedder.embed(question);
    } catch {
      vector = null;
    }
    embedMs = performance.now() - embedStart;
  }
  const searchFrom = performance.now();
  if (vector !== null) {
    factHits = (await vectorSearch(store, FACT_INDEX, vector)).filter((hit) =>
      graph.facts.has(hit.id),
    );
    decisionHits = (await vectorSearch(store, DECISION_INDEX, vector)).filter((hit) =>
      graph.decisions.has(hit.id),
    );
  } else {
    const query = keywords(question);
    const rank = (items: [string, string][]): Hit[] =>
      items
        .map(([id, text]) => ({ id, score: keywordScore(query, text) }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, SEARCH_TOP_K);
    factHits = rank([...graph.facts.values()].map((fact) => [fact.id, fact.text]));
    decisionHits = rank(
      [...graph.decisions.values()].map((d) => [d.id, decisionText(d.choice, d.reason)]),
    );
  }
  const itemHits = await searchSourceItems(store, vector, question);
  const searchMs = performance.now() - searchFrom;

  const traverseStart = performance.now();
  const minDecision = vector === null ? 0 : MIN_DECISION_SCORE;
  const minFact = vector === null ? 0 : MIN_FACT_SCORE;
  let anchor: string | undefined = decisionHits.find((hit) => hit.score >= minDecision)?.id;
  const topFact = factHits[0];
  const topDecision = decisionHits[0];
  if (
    topFact !== undefined &&
    topFact.score >= minFact &&
    (topDecision === undefined || topFact.score > topDecision.score)
  ) {
    // A fact matches better: answer with the decision based on it, if any.
    const based = [...graph.basedOn.entries()].find(([, facts]) => facts.includes(topFact.id));
    anchor = based?.[0] ?? anchor;
  }
  const chain =
    anchor === undefined ? [] : await chainFromHead(store, graph, await headOf(store, anchor));
  // Only facts close to the best match count as related, in vector mode.
  const relatedFloor =
    vector === null ? minFact : Math.max(minFact, (factHits[0]?.score ?? 0) - RELATED_FACT_MARGIN);
  const inChain = new Set(chain.flatMap((step) => step.basedOn.map((fact) => fact.id)));
  const facts: (FactCard & { score: number })[] = factHits
    .filter((hit) => hit.score >= relatedFloor && !inChain.has(hit.id))
    .slice(0, 4)
    .flatMap((hit) => {
      const fact = graph.facts.get(hit.id);
      return fact === undefined ? [] : [{ ...fact, score: hit.score }];
    });
  const traverseMs = performance.now() - traverseStart;

  return {
    question,
    mode: vector === null ? "keyword" : "vector",
    modeNote: vector === null ? status.note : null,
    semanticPending: false,
    chain,
    facts,
    items: itemHits,
    timings: {
      embedMs: embedMs === null ? null : Math.round(embedMs),
      searchMs: Math.round(searchMs),
      traverseMs: Math.round(traverseMs),
    },
  };
}
