// The dedicated worker that runs Relate's WebAssembly build with OPFS, and
// the embedding model. The page sends one WorkerRequest per step.

import type * as Tokenizers from "@huggingface/tokenizers";
import type * as RelateWasm from "@relate/relate-wasm";
import type * as Ort from "onnxruntime-web";
import { WRITE_BATCH_EVENTS } from "../gen/cypher.js";
import { EMBEDDING_DIMENSIONS } from "../gen/generator.js";
import {
  DATA_PREFIX,
  type GraphCounts,
  type GraphExport,
  VENDOR_ORT,
  VENDOR_RELATE_WASM,
  VENDOR_TOKENIZERS,
  type WorkerReply,
  type WorkerRequest,
} from "../gen/protocol.js";
import { percentile, round } from "../gen/timing.js";
import {
  countGraph,
  type GraphStore,
  type Row,
  runQueries,
  writeProject,
} from "../gen/workload.js";

declare const self: DedicatedWorkerGlobalScope;

type RelateModule = typeof RelateWasm;

let relate: { module: RelateModule; memory: WebAssembly.Memory } | undefined;
// Kept open on purpose: the page terminates the worker, as a reload would.
const openStores: RelateWasm.RelateDb[] = [];

async function loadRelate(): Promise<{ module: RelateModule; memory: WebAssembly.Memory }> {
  if (relate === undefined) {
    const module = (await import(`${VENDOR_RELATE_WASM}relate.js`)) as RelateModule;
    const output = await module.default();
    relate = { module, memory: output.memory };
  }
  return relate;
}

function wasmStore(db: RelateWasm.RelateDb): GraphStore {
  return {
    run(statement): Row[] {
      const envelope = JSON.parse(db.execute(statement.cypher, JSON.stringify(statement.params)));
      if (envelope.error !== null && envelope.error !== undefined) {
        throw new Error(String(envelope.error));
      }
      return envelope.rows as Row[];
    },
    // Relate 1.5.0's WebAssembly build has no explicit transactions, so each
    // statement commits on its own.
    transaction(body): void {
      body();
    },
  };
}

function memory(wasm: WebAssembly.Memory) {
  return { wasmMemoryMiB: Math.round(wasm.buffer.byteLength / 2 ** 20) };
}

async function opfsBytes(store: string): Promise<{ files: number; bytes: number }> {
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle("relate");
  const dir = await base.getDirectoryHandle(store);
  let files = 0;
  let bytes = 0;
  for await (const handle of dir.values()) {
    if (handle.kind === "file") {
      files++;
      bytes += (await (handle as FileSystemFileHandle).getFile()).size;
    }
  }
  return { files, bytes };
}

async function write(request: Extract<WorkerRequest, { step: "write" }>) {
  const { module, memory: wasm } = await loadRelate();
  const before = memory(wasm);
  const openStart = performance.now();
  const db = await module.RelateDb.open(`opfs://${request.store}`);
  const createMs = performance.now() - openStart;
  openStores.push(db);
  const store = wasmStore(db);
  const result = writeProject(store, { seed: request.seed, events: request.events });
  return {
    createMs: round(createMs),
    ...result,
    memoryBefore: before,
    memoryAfter: memory(wasm),
    graph: countGraph(store),
    opfs: await opfsBytes(request.store),
  };
}

async function reopen(request: Extract<WorkerRequest, { step: "reopen" }>) {
  const { module, memory: wasm } = await loadRelate();
  const before = memory(wasm);
  const start = performance.now();
  const db = await module.RelateDb.open(`opfs://${request.store}`);
  const openMs = performance.now() - start;
  openStores.push(db);
  const store = wasmStore(db);
  const afterOpen = memory(wasm);
  const graph = countGraph(store);
  const queries = runQueries(store, request.summary);
  return {
    openMs: round(openMs),
    memoryBefore: before,
    memoryAfterOpen: afterOpen,
    memoryAfterQueries: memory(wasm),
    graph,
    queries,
  };
}

/** Frees every open store, so its OPFS files are released as on a clean shutdown. */
function closeStores() {
  const start = performance.now();
  const closed = openStores.length;
  for (const db of openStores.splice(0)) {
    db.free();
  }
  return { closed, closeMs: round(performance.now() - start) };
}

async function lockProbe(request: Extract<WorkerRequest, { step: "lockProbe" }>) {
  const { module } = await loadRelate();
  try {
    const db = await module.RelateDb.open(`opfs://${request.store}`);
    openStores.push(db);
    return { secondOpenRefused: false, error: null };
  } catch (error) {
    return { secondOpenRefused: true, error: errorText(error) };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

// Identifiers from an export file go into Cypher text, so only plain names pass.
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IMPORT_BATCH = WRITE_BATCH_EVENTS;

function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`refusing the identifier ${JSON.stringify(name)} from the export file`);
  }
  return name;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group === undefined) {
      groups.set(k, [item]);
    } else {
      group.push(item);
    }
  }
  return groups;
}

/** Loads a graph export into an OPFS store, statement by statement. */
function importGraph(store: GraphStore, graph: GraphExport): void {
  const byLabel = groupBy(graph.nodes, (node) => node.label);
  for (const [rawLabel, nodes] of byLabel) {
    const label = identifier(rawLabel);
    store.run({
      cypher: `CREATE INDEX import_${label} IF NOT EXISTS FOR (n:${label}) ON (n._eid)`,
      params: {},
    });
    const vectorKeys = [...new Set(nodes.flatMap((node) => Object.keys(node.vectors)))].map(
      identifier,
    );
    const setVectors = vectorKeys
      .map(
        (key) =>
          `SET n.${key} = CASE WHEN r.vectors.${key} IS NULL THEN NULL ELSE vector(r.vectors.${key}, ${EMBEDDING_DIMENSIONS}, FLOAT32) END`,
      )
      .join(" ");
    for (const batch of chunks(nodes, IMPORT_BATCH)) {
      store.run({
        cypher: `UNWIND $rows AS r CREATE (n:${label}) SET n = r.props, n._eid = r.eid ${setVectors}`,
        params: { rows: batch },
      });
    }
  }
  const byShape = groupBy(
    graph.relationships,
    (rel) => `${rel.startLabel}|${rel.type}|${rel.endLabel}`,
  );
  for (const rels of byShape.values()) {
    const first = rels[0];
    if (first === undefined) {
      continue;
    }
    const startLabel = identifier(first.startLabel);
    const type = identifier(first.type);
    const endLabel = identifier(first.endLabel);
    for (const batch of chunks(rels, IMPORT_BATCH)) {
      store.run({
        cypher: `UNWIND $rows AS r
                 MATCH (a:${startLabel} {_eid: r.start}), (b:${endLabel} {_eid: r.end})
                 CREATE (a)-[x:${type}]->(b) SET x = r.props`,
        params: { rows: batch },
      });
    }
  }
}

async function rlImport(request: Extract<WorkerRequest, { step: "rlImport" }>) {
  const { module, memory: wasm } = await loadRelate();

  // 1. Is there any API that takes a file or bytes?
  const instanceMethods = Object.getOwnPropertyNames(module.RelateDb.prototype).filter(
    (name) => name !== "constructor" && !name.startsWith("__"),
  );
  const staticMethods = Object.getOwnPropertyNames(module.RelateDb).filter(
    (name) => !["length", "name", "prototype"].includes(name) && !name.startsWith("__"),
  );

  // 2. Can open() take a .rl name?
  let openRlName: string;
  try {
    openStores.push(await module.RelateDb.open("opfs://billing-rewrite.rl"));
    openRlName = "opened";
  } catch (error) {
    openRlName = errorText(error);
  }

  // 3. The logical path: Node.js exports the graph as JSON, the worker loads it.
  const fetchStart = performance.now();
  const response = await fetch(`${DATA_PREFIX}${request.exportFile}`);
  const exportBytes = Number(response.headers.get("content-length") ?? Number.NaN);
  const graph = (await response.json()) as GraphExport;
  const fetchParseMs = performance.now() - fetchStart;
  const db = await module.RelateDb.open("opfs://imported");
  openStores.push(db);
  const store = wasmStore(db);
  const importStart = performance.now();
  importGraph(store, graph);
  const importMs = performance.now() - importStart;
  const counts: GraphCounts = countGraph(store);
  const memoryAfterImport = memory(wasm);

  // 4. Place the .rl bytes where an OPFS store keeps its catalog, then open it.
  // This runs last, because a file the engine can't read may trap the instance.
  const rlBytes = await (await fetch(`${DATA_PREFIX}${request.rlFile}`)).arrayBuffer();
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle("relate", { create: true });
  const rawDir = await base.getDirectoryHandle("raw-rl", { create: true });
  const catalog = await rawDir.getFileHandle("catalog", { create: true });
  const writable = await catalog.createWritable();
  await writable.write(rlBytes);
  await writable.close();
  let rawCopy: { opened: boolean; nodes: number | null; error: string | null };
  try {
    const db = await module.RelateDb.open("opfs://raw-rl");
    openStores.push(db);
    rawCopy = { opened: true, nodes: countGraph(wasmStore(db)).nodes, error: null };
  } catch (error) {
    rawCopy = { opened: false, nodes: null, error: errorText(error) };
  }

  return {
    rlFileBytes: rlBytes.byteLength,
    api: { instanceMethods, staticMethods },
    openRlName,
    rawCopy,
    logicalImport: {
      exportBytes,
      fetchParseMs: round(fetchParseMs),
      importMs: round(importMs),
      expected: request.expected,
      imported: counts,
      matches:
        counts.nodes === request.expected.nodes &&
        counts.relationships === request.expected.relationships,
      memoryAfter: memoryAfterImport,
    },
  };
}

const EMBED_SENTENCES = {
  query: "Why did we switch to Stripe invoices?",
  related:
    "We moved billing to Stripe invoices because rendering PDFs ourselves would take 4 days.",
  unrelated: "The office kitchen closes at six on Fridays.",
};
const WARM_RUNS = 20;

async function embed(request: Extract<WorkerRequest, { step: "embed" }>) {
  const base = `https://huggingface.co/${request.model}/resolve/${request.revision}/`;
  const files = ["onnx/model_quantized.onnx", "tokenizer.json", "tokenizer_config.json"];
  const downloads: Record<string, { bytes: number; ms: number }> = {};
  const bodies: Record<string, ArrayBuffer> = {};
  const downloadStart = performance.now();
  for (const file of files) {
    const start = performance.now();
    const response = await fetch(`${base}${file}`, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`downloading ${file} failed with HTTP ${response.status}`);
    }
    const body = await response.arrayBuffer();
    bodies[file] = body;
    downloads[file] = { bytes: body.byteLength, ms: round(performance.now() - start) };
  }
  const downloadMs = performance.now() - downloadStart;
  const text = (file: string) => new TextDecoder().decode(bodies[file]);

  const ort = (await import(`${VENDOR_ORT}ort.wasm.min.mjs`)) as typeof Ort;
  ort.env.wasm.wasmPaths = VENDOR_ORT;
  // Threads need cross-origin isolation, which a plain static host may not give.
  ort.env.wasm.numThreads = 1;
  const { Tokenizer } = (await import(
    `${VENDOR_TOKENIZERS}tokenizers.min.mjs`
  )) as typeof Tokenizers;

  const loadStart = performance.now();
  const tokenizer = new Tokenizer(
    JSON.parse(text("tokenizer.json")),
    JSON.parse(text("tokenizer_config.json")),
  );
  const model = bodies["onnx/model_quantized.onnx"];
  if (model === undefined) {
    throw new Error("the model did not download");
  }
  const session = await ort.InferenceSession.create(new Uint8Array(model), {
    executionProviders: ["wasm"],
  });
  const loadMs = performance.now() - loadStart;

  const run = async (sentence: string): Promise<Float32Array> => {
    const encoding = tokenizer.encode(sentence);
    const length = encoding.ids.length;
    const tensor = (values: number[]) =>
      new ort.Tensor("int64", BigInt64Array.from(values.map(BigInt)), [1, length]);
    const feeds: Record<string, Ort.Tensor> = {
      input_ids: tensor(encoding.ids),
      attention_mask: tensor(encoding.attention_mask),
    };
    if (session.inputNames.includes("token_type_ids")) {
      feeds.token_type_ids = tensor(new Array<number>(length).fill(0));
    }
    const output = await session.run(feeds);
    const hidden = output.last_hidden_state;
    if (hidden === undefined) {
      throw new Error("the model returned no last_hidden_state");
    }
    // Mean pooling over the tokens, then L2 normalization, as sentence-transformers does.
    const data = hidden.data as Float32Array;
    const pooled = new Float32Array(EMBEDDING_DIMENSIONS);
    for (let token = 0; token < length; token++) {
      for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) {
        pooled[d] = (pooled[d] ?? 0) + (data[token * EMBEDDING_DIMENSIONS + d] ?? 0) / length;
      }
    }
    const norm = Math.hypot(...pooled);
    return pooled.map((value) => value / norm);
  };

  const coldStart = performance.now();
  const query = await run(EMBED_SENTENCES.query);
  const coldMs = performance.now() - coldStart;
  const warm: number[] = [];
  for (let i = 0; i < WARM_RUNS; i++) {
    const start = performance.now();
    await run(EMBED_SENTENCES.related);
    warm.push(performance.now() - start);
  }
  warm.sort((a, b) => a - b);
  const related = await run(EMBED_SENTENCES.related);
  const unrelated = await run(EMBED_SENTENCES.unrelated);
  const dot = (a: Float32Array, b: Float32Array) =>
    a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);

  let webgpu: string;
  const gpu = (navigator as WorkerNavigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (gpu === undefined) {
    webgpu = "navigator.gpu is missing";
  } else {
    webgpu = (await gpu.requestAdapter()) === null ? "no adapter" : "adapter available";
  }

  return {
    model: request.model,
    revision: request.revision,
    file: "onnx/model_quantized.onnx",
    downloads,
    downloadBytes: Object.values(downloads).reduce((sum, d) => sum + d.bytes, 0),
    downloadMs: round(downloadMs),
    backend: "onnxruntime-web wasm, 1 thread",
    loadMs: round(loadMs),
    coldEmbedMs: round(coldMs),
    warmEmbedMedianMs: round(percentile(warm, 0.5)),
    warmEmbedP95Ms: round(percentile(warm, 0.95)),
    dimensions: query.length,
    similarity: {
      related: round(dot(query, related), 4),
      unrelated: round(dot(query, unrelated), 4),
    },
    webgpu,
  };
}

async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.step) {
    case "write":
      return write(request);
    case "reopen":
      return reopen(request);
    case "lockProbe":
      return lockProbe(request);
    case "close":
      return closeStores();
    case "rlImport":
      return rlImport(request);
    case "embed":
      return embed(request);
  }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  let reply: WorkerReply;
  try {
    reply = { ok: true, result: await handle(event.data) };
  } catch (error) {
    reply = { ok: false, error: errorText(error) };
  }
  self.postMessage(reply);
};
