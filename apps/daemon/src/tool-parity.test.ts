// The daemon's MCP tools and core's shared tool contract (`@commons/core/tools`)
// must agree, because the web app's built-in assistant offers the same tools
// from core. Until the daemon reads them from core too, this test fails when
// either copy changes alone.

import {
  DEFAULT_ROW_LIMIT as CORE_DEFAULT_ROW_LIMIT,
  MAX_ROW_LIMIT as CORE_MAX_ROW_LIMIT,
  TOOL_NAMES as CORE_TOOL_NAMES,
  describeEvent as coreDescribeEvent,
  findSecret as coreFindSecret,
  parseTime as coreParseTime,
  parseUntil as coreParseUntil,
  showDate as coreShowDate,
  showTime as coreShowTime,
  TOOL_ARGUMENTS,
  TOOL_DESCRIPTIONS,
} from "@commons/core/tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { createMcpServer, TOOL_NAMES } from "./mcp.js";
import { DEFAULT_ROW_LIMIT, describeEvent, MAX_ROW_LIMIT } from "./memory.js";
import { findSecret } from "./secrets.js";
import { openTestProject, TEST_NOW } from "./test-support.js";
import { parseTime, parseUntil, showDate, showTime } from "./time.js";

async function listed(server: McpServer) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "parity", version: "0.0.0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

function attempt<T>(work: () => T): T | string {
  try {
    return work();
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
}

describe("the daemon's tools and core's tool contract", () => {
  it("have the same names, descriptions, and argument schemas", async () => {
    const { memory } = await openTestProject({ now: () => TEST_NOW });
    const daemon = await listed(createMcpServer(memory, { agent: "parity" }));
    const fromCore = new McpServer({ name: "core", version: "0.0.0" });
    for (const name of CORE_TOOL_NAMES) {
      fromCore.registerTool(
        name,
        { description: TOOL_DESCRIPTIONS[name], inputSchema: TOOL_ARGUMENTS[name] },
        async () => ({ content: [] }),
      );
    }
    expect([...TOOL_NAMES]).toEqual([...CORE_TOOL_NAMES]);
    expect(await listed(fromCore)).toEqual(daemon);
    expect([DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT]).toEqual([
      CORE_DEFAULT_ROW_LIMIT,
      CORE_MAX_ROW_LIMIT,
    ]);
  });

  it("scan for the same secrets", () => {
    const samples = [
      `sk-ant-${"a".repeat(30)}`,
      `sk-proj-${"b".repeat(40)}`,
      `ghp_${"c".repeat(36)}`,
      "AKIAABCDEFGHIJKLMNOP",
      "-----BEGIN RSA PRIVATE KEY-----",
      `sk_live_${"d".repeat(24)}`,
      "https://user:pass@example.com/x",
      "eyJabcdefghij.eyJabcdefghij.abcdefghijk",
      "nothing to see",
    ];
    expect(samples.map(coreFindSecret)).toEqual(samples.map(findSecret));
  });

  it("read and show times the same way", () => {
    const inputs: (string | number)[] = [
      "2h",
      "90m",
      "1d",
      "8d",
      "soon",
      TEST_NOW - 1,
      "2026-12-05",
    ];
    expect(inputs.map((value) => attempt(() => coreParseUntil(value, TEST_NOW)))).toEqual(
      inputs.map((value) => attempt(() => parseUntil(value, TEST_NOW))),
    );
    expect(attempt(() => coreParseTime("x", "since"))).toEqual(
      attempt(() => parseTime("x", "since")),
    );
    expect([coreShowTime(TEST_NOW), coreShowDate(TEST_NOW)]).toEqual([
      showTime(TEST_NOW),
      showDate(TEST_NOW),
    ]);
  });

  it("describe events in the same words", async () => {
    const { memory } = await openTestProject({ now: () => TEST_NOW });
    const item = await memory.openWorkItem("Billing");
    const task = await memory.createTask("Retries", item.id);
    const fact = await memory.remember("a", {
      text: "Stripe retries for 3 days",
      source: { kind: "url", ref: "https://docs.stripe.com" },
    });
    const first = await memory.decide("a", { choice: "Queue", reason: "Timeouts" });
    const second = await memory.decide("a", {
      choice: "Queue in Redis",
      reason: "Durable",
      supersedes: [first.id],
    });
    const claim = await memory.claim("a", { task: task.id, until: "2h" });
    const handoff = await memory.handoff("a", { task: task.id, done: "Half", remaining: "Rest" });
    const names = new Map([[memory.me, "Me"]]);
    const dates = new Map([[first.id, TEST_NOW]]);
    for (const written of [item, task, fact, first, second, claim, handoff]) {
      expect(coreDescribeEvent(written.event, names, dates)).toBe(
        describeEvent(written.event, names, dates),
      );
    }
  });
});
