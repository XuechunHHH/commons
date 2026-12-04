// The CI smoke run: the whole Node.js bench at 1,000 events. It forks the
// compiled bench, so `tsc -b` must run first, as `npm run check` does.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { VECTOR_TOP_K } from "../gen/cypher.js";
import { LONG_CHAIN_DECISIONS } from "../gen/generator.js";

const CLI = fileURLToPath(new URL("../../dist/node/cli.js", import.meta.url));
const SMOKE_EVENTS = 1_000;
const SMOKE_PROJECTS = 20;
const out = mkdtempSync(join(tmpdir(), "commons-bench-smoke-"));

afterAll(() => rmSync(out, { recursive: true, force: true }));

function read(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(out, name), "utf8"));
}

describe("bench smoke run", () => {
  it("runs end to end at 1,000 events and loses no writes", async () => {
    expect(existsSync(CLI), "run `tsc -b` first, as `npm run check` does").toBe(true);
    await promisify(execFile)(process.execPath, [
      CLI,
      "--events",
      String(SMOKE_EVENTS),
      "--projects",
      "--project-count",
      String(SMOKE_PROJECTS),
      "--project-events",
      "200",
      "--concurrency",
      "--writes",
      "500",
      "--out",
      out,
      "--limit-minutes",
      "1",
    ]);

    const store = read(`node-${SMOKE_EVENTS}.json`) as {
      write: { status: string; result: { events: number; graph: { nodes: number } } };
      open: {
        status: string;
        result: { graph: { nodes: number }; queries: Record<string, { rows: number }> };
      };
    };
    expect(store.write.status).toBe("ok");
    expect(store.write.result.events).toBe(SMOKE_EVENTS);
    expect(store.open.status).toBe("ok");
    expect(store.open.result.graph.nodes).toBe(store.write.result.graph.nodes);
    expect(store.open.result.queries.supersedesChain?.rows).toBe(LONG_CHAIN_DECISIONS);
    expect(store.open.result.queries.vectorSearchWithTraversal?.rows).toBe(VECTOR_TOP_K);

    const projects = read("node-all-projects.json") as {
      page: { status: string; result: { stores: number } };
    };
    expect(projects.page.status).toBe("ok");
    expect(projects.page.result.stores).toBe(SMOKE_PROJECTS);

    const concurrency = read("node-concurrency.json") as {
      twoConnectionsOneProcess: {
        status: string;
        result: {
          autoCommitAsync: { lostWrites: number };
          overlappingTransactions: { lostWrites: number };
          sameNodeUpdates: { lostUpdates: number; gaveUp: number };
        };
      };
      twoProcesses: { lostWrites: number };
    };
    expect(concurrency.twoConnectionsOneProcess.status).toBe("ok");
    expect(concurrency.twoConnectionsOneProcess.result.autoCommitAsync.lostWrites).toBe(0);
    expect(concurrency.twoConnectionsOneProcess.result.overlappingTransactions.lostWrites).toBe(0);
    expect(concurrency.twoConnectionsOneProcess.result.sameNodeUpdates).toMatchObject({
      lostUpdates: 0,
      gaveUp: 0,
    });
    expect(concurrency.twoProcesses.lostWrites).toBe(0);
  });
});
