// The event log and the graph live in one .rl file: write events, close the
// file, reopen it, and get the same graph; then rebuild and get it again.
//
// @relate/relate 1.5.0 has no Database.close, and a second open of a file in
// the same process fails while the first handle lives. So each open of the
// file runs in a child Node.js process that serves Cypher over stdin and
// stdout, and closing the file means ending that process.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { eventId } from "./events.js";
import { Projector } from "./projector.js";
import type { GraphParams, GraphRow, GraphRun, GraphStore } from "./store.js";
import {
  makeEvent,
  makeEventWithId,
  TEST_CREATOR,
  TEST_EPOCH_MS,
  TEST_PROJECT,
} from "./test-support.js";

const OPTIONS = { project: TEST_PROJECT, creator: TEST_CREATOR };

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

// The child process: opens the .rl file named by RELATE_FILE and runs one
// JSON request per line. It checkpoints before it exits.
const CHILD_SCRIPT = `
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
const require = createRequire(process.cwd() + "/package.json");
const { Database } = require("@relate/relate");
const db = Database.open(process.env.RELATE_FILE);
const connection = db.connect();
const reply = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  try {
    if (request.op === "close") {
      db.checkpoint();
      reply({ rows: [] });
      process.exit(0);
    } else if (request.op === "query") {
      reply({ rows: connection.query(request.cypher, request.params).rows });
    } else {
      reply({ rows: [], value: connection[request.op]() });
    }
  } catch (error) {
    reply({ error: String(error && error.message) });
  }
}
`;

type Reply = { rows: GraphRow[]; error?: string };

// A GraphStore whose database is open in a child process.
class ChildProcessStore implements GraphStore {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #lines: Interface;
  readonly #waiting: { resolve: (reply: Reply) => void; reject: (error: Error) => void }[] = [];
  #stderr = "";

  constructor(file: string) {
    this.#child = spawn(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT], {
      cwd: PACKAGE_DIR,
      env: { ...process.env, RELATE_FILE: file },
    });
    this.#lines = createInterface({ input: this.#child.stdout });
    this.#lines.on("line", (line) => this.#waiting.shift()?.resolve(JSON.parse(line) as Reply));
    this.#child.stderr.on("data", (chunk) => {
      this.#stderr += String(chunk);
    });
    // If the child dies, fail every waiting request at once, with its stderr.
    this.#child.on("exit", (code) => {
      for (const waiting of this.#waiting.splice(0)) {
        waiting.reject(new Error(`the Relate child process exited (${code}): ${this.#stderr}`));
      }
    });
  }

  readonly run: GraphRun = (cypher, params) =>
    this.#send({ op: "query", cypher, params: params ?? {} });

  async transaction<T>(work: (run: GraphRun) => Promise<T>): Promise<T> {
    await this.#send({ op: "begin" });
    let result: T;
    try {
      result = await work(this.run);
    } catch (error) {
      await this.#send({ op: "rollback" });
      throw error;
    }
    await this.#send({ op: "commit" });
    return result;
  }

  async close(): Promise<void> {
    const exited = new Promise((resolve) => this.#child.once("exit", resolve));
    await this.#send({ op: "close" });
    await exited;
  }

  #send(request: { op: string; cypher?: string; params?: GraphParams }): Promise<GraphRow[]> {
    return new Promise((resolve, reject) => {
      this.#waiting.push({
        resolve: (reply) =>
          reply.error === undefined ? resolve(reply.rows) : reject(new Error(reply.error)),
        reject,
      });
      this.#child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  }
}

describe("a project in one .rl file", () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("gives the same graph after closing and reopening, and after a rebuild", async () => {
    directory = await mkdtemp(join(tmpdir(), "commons-core-"));
    const file = join(directory, "project.rl");

    const work = await makeEventWithId("WorkItemOpened", { title: "Billing" });
    const task = await makeEventWithId("TaskCreated", { title: "Retries", workItem: work.id });
    const events = [
      makeEvent("MemberAdded", { member: "ana", name: "Ana" }),
      work.event,
      task.event,
      makeEvent("TaskStatusChanged", { task: task.id, status: "doing" }, { ms: TEST_EPOCH_MS + 1 }),
      makeEvent("FactAdded", {
        text: "Retries need backoff",
        sources: [{ kind: "url", ref: "https://example.com/retries" }],
        task: task.id,
      }),
      makeEvent("DecisionMade", { choice: "Exponential backoff", reason: "Stripe advises it" }),
      makeEvent("Claimed", { task: task.id, until: TEST_EPOCH_MS + 60_000 }, { agent: "claude" }),
    ];

    const first = new ChildProcessStore(file);
    const writer = await Projector.open(first, OPTIONS);
    await writer.apply(events.slice(0, 3));
    await writer.apply(events.slice(3));
    const written = await writer.dump();
    await first.close();

    const second = new ChildProcessStore(file);
    try {
      const reader = await Projector.open(second, OPTIONS);
      expect(await reader.dump()).toBe(written);
      expect(await reader.rebuild()).toEqual({ projected: events.length, skipped: [] });
      expect(await reader.dump()).toBe(written);
      const ids = await Promise.all(events.map((event) => eventId(event)));
      expect(await reader.apply(events)).toEqual({
        outcomes: ids.map((id) => ({ status: "duplicate", id })),
      });
    } finally {
      await second.close();
    }
    expect(written).toContain("Retries need backoff");
  }, 30_000);
});
