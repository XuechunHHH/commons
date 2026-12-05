// npm run bench:browser -w packages/bench -- --events 100000
// Serves the bench page on 127.0.0.1, drives Chromium through Playwright, and
// writes results/browser-<events>.json.

import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright";
import type { ProjectSummary } from "../gen/generator.js";
import {
  DATA_PREFIX,
  type GraphCounts,
  VENDOR_ORT,
  VENDOR_RELATE_WASM,
  VENDOR_TOKENIZERS,
  type WorkerRequest,
} from "../gen/protocol.js";
import { exportGraph } from "./export-graph.js";
import { packageDir } from "./machine.js";
import {
  DEFAULT_LIMIT_MINUTES,
  DEFAULT_SEED,
  envelope,
  RESULTS_DIR,
  writeResult,
} from "./node-bench.js";
import { openStore } from "./relate-store.js";
import { runChild } from "./run-child.js";
import { startStaticServer } from "./static-server.js";

/** The embedding model LLD-01 starts with, pinned to one revision. */
export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_MODEL_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
export const EMBEDDING_MODEL_LICENSE = "apache-2.0";

/** The binary that onnxruntime-web's wasm build loads. */
const ORT_WASM_FILE = "ort-wasm-simd-threaded.wasm";

const PACKAGE_DIR = fileURLToPath(new URL("../..", import.meta.url));

const { values } = parseArgs({
  options: {
    events: { type: "string", default: "100000" },
    "import-events": { type: "string", default: "10000" },
    seed: { type: "string", default: String(DEFAULT_SEED) },
    out: { type: "string", default: RESULTS_DIR },
    "limit-minutes": { type: "string", default: String(DEFAULT_LIMIT_MINUTES) },
    "skip-embedding": { type: "boolean", default: false },
  },
});

const events = Number(values.events);
const importEvents = Number(values["import-events"]);
const seed = Number(values.seed);
const limitMs = Number(values["limit-minutes"]) * 60_000;
for (const [name, value] of Object.entries({ events, importEvents, seed, limitMs })) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

type StepOutcome =
  | { status: "ok"; elapsedMs: number; result: unknown }
  | { status: "failed"; elapsedMs: number; error: string };

async function step(page: Page, worker: string, request: WorkerRequest): Promise<StepOutcome> {
  const start = performance.now();
  console.log(`browser: ${request.step} in worker ${worker}`);
  const elapsedMs = () => Math.round(performance.now() - start);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${limitMs} ms`)), limitMs);
  });
  try {
    const reply = (await Promise.race([
      page.evaluate(
        ([name, body]) =>
          (
            globalThis as unknown as {
              bench: { post(name: string, body: unknown): Promise<unknown> };
            }
          ).bench.post(name, body),
        [worker, request] as const,
      ),
      timeout,
    ])) as { ok: true; result: unknown } | { ok: false; error: string };
    return reply.ok
      ? { status: "ok", elapsedMs: elapsedMs(), result: reply.result }
      : { status: "failed", elapsedMs: elapsedMs(), error: reply.error };
  } catch (error) {
    return { status: "failed", elapsedMs: elapsedMs(), error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function benchCall(page: Page, method: "start" | "terminate", name: string): Promise<void> {
  await page.evaluate(
    ([m, n]) =>
      (globalThis as unknown as { bench: Record<string, (name: string) => void> }).bench[m]?.(n),
    [method, name] as const,
  );
}

const workDir = mkdtempSync(join(tmpdir(), "commons-bench-browser-"));
try {
  // A small store for the .rl questions, written and exported by Node.js.
  const rlFile = "export-source.rl";
  const exportFile = "export-source.json";
  const rlPath = join(workDir, rlFile);
  const written = await runChild(
    { kind: "write", path: rlPath, seed, events: importEvents },
    { limitMs },
  );
  if (written.status !== "ok") {
    throw new Error(`writing the export source failed: ${JSON.stringify(written)}`);
  }
  const source = openStore(rlPath, { readOnly: true });
  const graph = exportGraph(source.connection);
  writeFileSync(join(workDir, exportFile), JSON.stringify(graph));
  const expected: GraphCounts = {
    nodes: graph.nodes.length,
    relationships: graph.relationships.length,
  };
  copyFileSync(rlPath, join(workDir, "copy.rl"));

  const server = await startStaticServer({
    index: join(PACKAGE_DIR, "web", "index.html"),
    mounts: {
      "/dist/browser/": join(PACKAGE_DIR, "dist", "browser"),
      [VENDOR_RELATE_WASM]: packageDir("@relate/relate-wasm"),
      [VENDOR_ORT]: join(packageDir("onnxruntime-web"), "dist"),
      [VENDOR_TOKENIZERS]: join(packageDir("@huggingface/tokenizers"), "dist"),
      [DATA_PREFIX]: workDir,
    },
  });
  console.log(`browser: serving on ${server.origin}`);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(server.origin);
    await page.waitForFunction(
      () => (globalThis as unknown as { benchReady?: boolean }).benchReady,
    );

    const store = `bench-${events}`;
    await benchCall(page, "start", "writer");
    const write = await step(page, "writer", { step: "write", store, seed, events });
    // Terminating the worker is what a reload does: no destructors run.
    await benchCall(page, "terminate", "writer");

    let reopen: StepOutcome | { status: "skipped" } = { status: "skipped" };
    let lock: StepOutcome | { status: "skipped" } = { status: "skipped" };
    if (write.status === "ok") {
      const summary = (write.result as { summary: ProjectSummary }).summary;
      await benchCall(page, "start", "reader");
      reopen = await step(page, "reader", { step: "reopen", store, summary });
      await benchCall(page, "start", "second");
      lock = await step(page, "second", { step: "lockProbe", store });
      await benchCall(page, "terminate", "second");
      await benchCall(page, "terminate", "reader");
    }

    // A clean reopen: open the store, close it cleanly (free), reload the page
    // as a person would, and reopen in a fresh worker. The reopen above follows
    // a terminated worker, which is what a crash or a closed tab leaves.
    let cleanReopen: StepOutcome | { status: "skipped" } = { status: "skipped" };
    let cleanClose: StepOutcome | { status: "skipped" } = { status: "skipped" };
    if (write.status === "ok") {
      const summary = (write.result as { summary: ProjectSummary }).summary;
      await benchCall(page, "start", "closer");
      await step(page, "closer", { step: "reopen", store, summary });
      cleanClose = await step(page, "closer", { step: "close" });
      await benchCall(page, "terminate", "closer");
      await page.reload();
      await page.waitForFunction(
        () => (globalThis as unknown as { benchReady?: boolean }).benchReady,
      );
      await benchCall(page, "start", "clean");
      cleanReopen = await step(page, "clean", { step: "reopen", store, summary });
      await benchCall(page, "terminate", "clean");
    }

    const pageThread = await page.evaluate(() =>
      (
        globalThis as unknown as { bench: { pageThreadOpen(): Promise<unknown> } }
      ).bench.pageThreadOpen(),
    );

    await benchCall(page, "start", "importer");
    const rlImport = await step(page, "importer", {
      step: "rlImport",
      rlFile: "copy.rl",
      exportFile,
      expected,
    });
    await benchCall(page, "terminate", "importer");

    let embedding: StepOutcome | { status: "skipped" } = { status: "skipped" };
    if (!values["skip-embedding"]) {
      await benchCall(page, "start", "embedder");
      embedding = await step(page, "embedder", {
        step: "embed",
        model: EMBEDDING_MODEL,
        revision: EMBEDDING_MODEL_REVISION,
      });
      await benchCall(page, "terminate", "embedder");
    }

    const result = {
      ...envelope(),
      browser: { name: "chromium", version: browser.version(), headless: true },
      wasmAssetBytes: {
        relate: statSync(join(packageDir("@relate/relate-wasm"), "relate_bg.wasm")).size,
        onnxruntime: statSync(join(packageDir("onnxruntime-web"), "dist", ORT_WASM_FILE)).size,
      },
      events,
      seed,
      opfs: {
        write,
        reopen,
        cleanClose,
        cleanReopen,
        secondWorkerOpen: lock,
        pageThreadOpen: pageThread,
      },
      rlImport: { sourceEvents: importEvents, ...rlImport },
      embedding: { license: EMBEDDING_MODEL_LICENSE, ...embedding },
    };
    console.log(`wrote ${writeResult(values.out, `browser-${events}.json`, result)}`);
  } finally {
    await browser.close();
    await server.close();
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
