// Every MCP tool and resource through the SDK's in-memory transport, against
// a fresh in-memory store, including the error messages.

import { eventId, formatHlc, parseEvent } from "@commons/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it } from "vitest";
import { createMcpServer, RESOURCE_URIS, TOOL_NAMES } from "./mcp.js";
import type { ProjectMemory } from "./memory.js";
import { openTestProject, TEST_IDENTITY, TEST_NOW, TEST_SETTINGS } from "./test-support.js";

type ToolResult = { isError?: boolean; text: string; json: unknown };

let memory: ProjectMemory;
let client: Client;
let clock: number;

async function connect(agent: string): Promise<Client> {
  const server = createMcpServer(memory, { agent });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const next = new Client({ name: "test", version: "0.0.0" });
  await next.connect(clientSide);
  return next;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  const text = result.content.map((part) => part.text).join("");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { ...(result.isError === undefined ? {} : { isError: result.isError }), text, json };
}

// biome-ignore lint/suspicious/noExplicitAny: test results are read loosely.
function body(result: ToolResult): any {
  expect(result.isError, result.text).not.toBe(true);
  return result.json;
}

const SOURCE = { kind: "file", ref: "src/tax.ts@3f2a1c" };

beforeEach(async () => {
  clock = TEST_NOW;
  memory = (await openTestProject({ now: () => clock++ })).memory;
  client = await connect("claude");
});

describe("tools", () => {
  it("lists every tool and resource", async () => {
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri).sort()).toEqual(
      Object.values(RESOURCE_URIS).sort(),
    );
  });

  it("remember records a fact with its source, and recall finds it", async () => {
    const recorded = body(
      await call("remember", {
        text: "Tax is rounded half-even per line",
        about: ["tax rounding"],
        source: SOURCE,
      }),
    );
    expect(recorded.recorded).toBe("Recorded a fact: Tax is rounded half-even per line");
    const found = body(await call("recall", { query: "rounding" }));
    expect(found.facts.rows).toEqual([
      expect.objectContaining({
        id: recorded.id,
        text: "Tax is rounded half-even per line",
        about: ["tax rounding"],
        sources: ["file: src/tax.ts@3f2a1c"],
        by: "Ana",
      }),
    ]);
  });

  it("remember rejects a fact without a source, and a secret", async () => {
    const missing = await call("remember", { text: "No source" });
    expect(missing.isError).toBe(true);
    // The SDK checks the arguments first, and its message names the field.
    expect(missing.text).toBe(
      "MCP error -32602: Input validation error: Invalid arguments for tool remember: Invalid input: expected object, received undefined at source",
    );
    const secret = await call("remember", {
      text: "The key is AKIAABCDEFGHIJKLMNOP",
      source: SOURCE,
    });
    expect(secret.isError).toBe(true);
    expect(secret.text).toBe(
      '"text" looks like it contains an AWS access key id. Commons never stores secrets: remove it and call again.',
    );
  });

  it("decide records a decision and supersedes keeps the old one in the history", async () => {
    const first = body(
      await call("decide", { choice: "Render PDFs ourselves", reason: "No vendor yet" }),
    );
    const second = body(
      await call("decide", {
        choice: "Use Stripe invoices",
        reason: "PDF rendering took 4 days",
        supersedes: first.id,
      }),
    );
    expect(second.recorded).toBe(
      'Recorded a decision: Use Stripe invoices (replaces "Render PDFs ourselves")',
    );
    const found = body(await call("recall", { query: "pdf" }));
    const byId = new Map(found.decisions.rows.map((row: { id: string }) => [row.id, row]));
    expect(byId.get(first.id)).toMatchObject({ current: false, superseded_by: [second.id] });
    expect(byId.get(second.id)).toMatchObject({ current: true, supersedes: [first.id] });
  });

  it("decide supersedes a list of decisions, and both stay in the history", async () => {
    const first = body(await call("decide", { choice: "Render PDFs", reason: "no vendor" }));
    const second = body(await call("decide", { choice: "Email PDFs", reason: "simple" }));
    const merged = body(
      await call("decide", {
        choice: "Use Stripe invoices",
        reason: "one vendor for both",
        supersedes: [first.id, second.id],
      }),
    );
    expect(merged.recorded).toBe(
      'Recorded a decision: Use Stripe invoices (replaces "Render PDFs", "Email PDFs")',
    );
    const found = body(await call("recall", { query: "pdfs stripe" }));
    const byId = new Map(found.decisions.rows.map((row: { id: string }) => [row.id, row]));
    expect(byId.get(merged.id)).toMatchObject({
      current: true,
      supersedes: [first.id, second.id].sort(),
    });
    expect(byId.get(first.id)).toMatchObject({ current: false, superseded_by: [merged.id] });
    expect(byId.get(second.id)).toMatchObject({ current: false, superseded_by: [merged.id] });
    const unknown = await call("decide", {
      choice: "x",
      reason: "y",
      supersedes: [first.id, "c".repeat(64)],
    });
    expect(unknown.text).toBe(
      `No decision has id "${"c".repeat(64)}". Call recall with words from that decision to find its id.`,
    );
  });

  it("remember keeps a fact private by default, and project when asked", async () => {
    const mine = body(await call("remember", { text: "Mine only", source: SOURCE }));
    expect(mine.scope).toBe("private");
    const shared = body(
      await call("remember", { text: "For everyone", source: SOURCE, scope: "project" }),
    );
    expect(shared.scope).toBe("project");
    const found = body(await call("recall", { query: "mine everyone" }));
    expect(
      Object.fromEntries(
        found.facts.rows.map((row: { text: string; scope: string }) => [row.text, row.scope]),
      ),
    ).toEqual({ "Mine only": "private", "For everyone": "project" });
    expect((await call("remember", { text: "x", source: SOURCE, scope: "team" })).isError).toBe(
      true,
    );
  });

  it("recall as_of shows a decision as current before it was superseded", async () => {
    const first = body(await call("decide", { choice: "Ship PDFs", reason: "simple" }));
    clock = TEST_NOW + 1_000_000;
    body(await call("decide", { choice: "Ship Stripe", reason: "faster", supersedes: first.id }));
    const now = body(await call("recall", { query: "ship" }));
    expect(now.decisions.rows.map((row: { current: boolean }) => row.current)).toEqual([
      true,
      false,
    ]);
    const old = body(await call("recall", { query: "ship", as_of: TEST_NOW + 500_000 }));
    expect(old.decisions.rows.map((row: { choice: string }) => row.choice)).toEqual(["Ship PDFs"]);
    expect(old.decisions.rows[0].current).toBe(true);
  });

  it("decide explains a missing reason and an unknown supersedes id", async () => {
    const noReason = await call("decide", { choice: "Use Stripe", reason: "  " });
    expect(noReason.isError).toBe(true);
    expect(noReason.text).toBe(
      "The event was rejected: reason: a decision needs a non-empty reason. Fix the named argument and call again.",
    );
    const unknown = await call("decide", {
      choice: "Use Stripe",
      reason: "fast",
      supersedes: "a".repeat(64),
    });
    expect(unknown.text).toBe(
      `No decision has id "${"a".repeat(64)}". Call recall with words from that decision to find its id.`,
    );
    const malformed = await call("decide", { choice: "x", reason: "y", supersedes: "12/3" });
    expect(malformed.text).toBe(
      '"supersedes" must be an ID of 64 lowercase hex characters. Call recall to find it.',
    );
  });

  it("recall explains an empty query and a bad as_of", async () => {
    expect((await call("recall", { query: "?" })).text).toBe(
      '"query" needs at least one word of two or more letters.',
    );
    expect((await call("recall", { query: "tax", as_of: "yesterday" })).text).toContain(
      '"as_of" must be an ISO 8601 time',
    );
  });

  it("work and tasks list open items, with claims", async () => {
    const workItem = await memory.openWorkItem("Invoices", "Send invoices through Stripe");
    const task = await memory.createTask("Parser speed", workItem.id);
    await memory.createTask("Webhook retries", workItem.id);
    const work = body(await call("work"));
    expect(work.rows).toEqual([
      expect.objectContaining({ id: workItem.id, title: "Invoices", open_tasks: 2, done_tasks: 0 }),
    ]);
    body(await call("claim", { task: task.id, until: "2h" }));
    const tasks = body(await call("tasks", { filter: { work_item: workItem.id } }));
    expect(tasks.rows.map((row: { title: string }) => row.title)).toEqual([
      "Parser speed",
      "Webhook retries",
    ]);
    expect(tasks.rows[0].claims).toEqual([
      expect.objectContaining({ by: "Ana", mine: true, until: "2026-12-04 14:00 UTC" }),
    ]);
    const filtered = body(await call("tasks", { filter: { text: "webhook" } }));
    expect(filtered.rows).toHaveLength(1);
  });

  it("rows are limited and the result says so", async () => {
    for (let index = 0; index < 3; index += 1) {
      await memory.createTask(`Task ${index}`);
    }
    const limited = body(await call("tasks", { limit: 2 }));
    expect(limited.rows).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    const tooMany = await call("tasks", { limit: 1000 });
    expect(tooMany.isError).toBe(true);
  });

  it("claim, release, and handoff work on a task and explain mistakes", async () => {
    const task = await memory.createTask("Parser speed");
    expect((await call("claim", { task: "b".repeat(64), until: "1h" })).text).toBe(
      `No task has id "${"b".repeat(64)}". Call tasks to list task ids.`,
    );
    expect((await call("claim", { task: task.id, until: "30d" })).text).toBe(
      '"until" can be at most 7 days ahead. Claim again later to extend.',
    );
    expect((await call("release", { task: task.id })).text).toBe(
      `You hold no live claim on task "${task.id}". Call tasks to see who holds which claim.`,
    );
    const claimed = body(await call("claim", { task: task.id, until: "90m" }));
    expect(claimed.recorded).toBe("Claimed a task until 2026-12-04 13:30 UTC");
    const released = body(await call("release", { task: task.id }));
    expect(released.released).toEqual([claimed.claim]);
    const handoff = body(
      await call("handoff", {
        task: task.id,
        done: "Profiled the parser",
        remaining: "Cache tokens",
      }),
    );
    expect(handoff.recorded).toBe("Handed off: done Profiled the parser");
  });

  it("brief pages through changes oldest first, so a limit loses nothing", async () => {
    for (const choice of ["One", "Two", "Three"]) {
      body(await call("decide", { choice, reason: "r" }));
    }
    const seen: string[] = [];
    for (let page = 0; page < 5; page += 1) {
      const result = body(await call("brief", { limit: 2 }));
      seen.push(...result.changes.rows.map((row: { what: string }) => row.what));
      if (!result.changes.truncated) {
        break;
      }
      expect(result.next).toBe("More changes are waiting: call brief again.");
    }
    expect(seen).toEqual([
      "Added member: Ana",
      "Recorded a decision: One",
      "Recorded a decision: Two",
      "Recorded a decision: Three",
    ]);
    expect(body(await call("brief")).changes.rows).toEqual([]);
  });

  it("decide and handoff refuse secrets, and decide refuses unknown facts", async () => {
    expect(
      (await call("decide", { choice: `Use key ghp_${"a".repeat(36)}`, reason: "r" })).text,
    ).toBe(
      '"choice" looks like it contains a GitHub token. Commons never stores secrets: remove it and call again.',
    );
    const task = await memory.createTask("Parser speed");
    expect(
      (
        await call("handoff", {
          task: task.id,
          done: "Rotated",
          remaining: `Use sk_live_${"c".repeat(24)}`,
        })
      ).text,
    ).toBe(
      '"remaining" looks like it contains a Stripe secret key. Commons never stores secrets: remove it and call again.',
    );
    expect(
      (await call("decide", { choice: "x", reason: "y", based_on: ["d".repeat(64)] })).text,
    ).toBe(
      `No fact has id "${"d".repeat(64)}". Call recall with words from that fact to find its id.`,
    );
    const fact = body(await call("remember", { text: "Parsing is slow", source: SOURCE }));
    expect(
      body(await call("decide", { choice: "Cache", reason: "slow", based_on: [fact.id] })).id,
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it("timeline matches a name against values, not field names", async () => {
    body(await call("decide", { choice: "Use Stripe", reason: "fast" }));
    expect(body(await call("timeline", { entity: "reason" })).rows).toEqual([]);
    expect(body(await call("timeline", { entity: "choice" })).rows).toEqual([]);
    expect(body(await call("timeline", { entity: "FAST" })).rows).toHaveLength(1);
  });

  it("brief returns what changed since the agent's last brief", async () => {
    body(await call("decide", { choice: "Use Stripe", reason: "fast" }));
    const first = body(await call("brief"));
    expect(first.since).toBeNull();
    expect(first.counts).toEqual({ MemberAdded: 1, DecisionMade: 1 });
    body(await call("remember", { text: "Stripe has invoices", source: SOURCE }));
    const second = body(await call("brief"));
    expect(second.counts).toEqual({ FactAdded: 1 });
    expect(second.changes.rows[0]).toMatchObject({ by: "Ana", agent: "claude" });
    // Each agent has its own cursor.
    client = await connect("codex");
    expect(Object.keys(body(await call("brief")).counts).sort()).toEqual([
      "DecisionMade",
      "FactAdded",
      "MemberAdded",
    ]);
  });

  it("timeline never shows or searches retracted text, or a rename that does not count", async () => {
    const opened = await openTestProject({ now: () => clock++ });
    memory = opened.memory;
    client = await connect("claude");
    const apply = async (author: string, kind: string, value: unknown, counter: number) => {
      const event = parseEvent({
        v: 1,
        kind,
        project: TEST_SETTINGS.id,
        author,
        hlc: formatHlc({ ms: TEST_NOW + 1000, counter, member: author }),
        body: value,
      });
      await opened.projector.apply(event);
      return eventId(event);
    };
    const ana = TEST_IDENTITY.memberId;
    const work = await apply(ana, "WorkItemOpened", { title: "Billing" }, 0);
    // Bo may not rename Ana's work item, so the title stays.
    await apply("bo-device", "WorkItemRenamed", { workItem: work, title: "Hijacked" }, 1);
    const fact = await apply(
      ana,
      "FactAdded",
      { text: "Zebra token", sources: [SOURCE], scope: "project" },
      2,
    );
    await apply(ana, "Retracted", { target: fact, targetKind: "FactAdded", reason: "oops" }, 3);
    const rows = body(await call("timeline", { since: TEST_NOW })).rows as {
      what: string;
      retracted: boolean;
    }[];
    const text = rows.map((row) => row.what).join("\n");
    expect(text).toContain("Renamed a work item");
    expect(text).toContain("Recorded a fact");
    expect(text).not.toMatch(/Hijacked|Zebra/);
    expect(body(await call("timeline", { entity: "hijacked" })).rows).toEqual([]);
    expect(body(await call("timeline", { entity: "zebra" })).rows).toEqual([]);
    expect(body(await call("brief")).counts).not.toHaveProperty("WorkItemRenamed");
  });

  it("timeline keeps a replaced rename's title, and hides a retracted work item's renames", async () => {
    const opened = await openTestProject({ now: () => clock++ });
    memory = opened.memory;
    client = await connect("claude");
    const apply = async (kind: string, value: unknown, counter: number) => {
      const event = parseEvent({
        v: 1,
        kind,
        project: TEST_SETTINGS.id,
        author: TEST_IDENTITY.memberId,
        hlc: formatHlc({ ms: TEST_NOW + 1000, counter, member: TEST_IDENTITY.memberId }),
        body: value,
      });
      await opened.projector.apply(event);
      return eventId(event);
    };
    const work = await apply("WorkItemOpened", { title: "Billing" }, 0);
    await apply("WorkItemRenamed", { workItem: work, title: "Payments" }, 1);
    await apply("WorkItemRenamed", { workItem: work, title: "Invoicing" }, 2);
    const whats = async (args: Record<string, unknown>) =>
      (body(await call("timeline", args)).rows as { what: string }[]).map((row) => row.what);
    expect(await whats({ entity: "payments" })).toEqual(["Renamed a work item to: Payments"]);
    // The brief shows only the rename that set the current title.
    const brief = body(await call("brief")).changes.rows as { what: string }[];
    expect(brief.map((row) => row.what).filter((what) => what.startsWith("Renamed"))).toEqual([
      "Renamed a work item to: Invoicing",
    ]);
    const gone = await apply("WorkItemOpened", { title: "Secret plan" }, 3);
    await apply("WorkItemRenamed", { workItem: gone, title: "Secretname" }, 4);
    await apply("Retracted", { target: gone, targetKind: "WorkItemOpened", reason: "oops" }, 5);
    expect(await whats({ entity: "secretname" })).toEqual([]);
    expect((await whats({ since: TEST_NOW })).join("\n")).not.toContain("Secretname");
  });

  it("timeline lists events about an entity, or since a time", async () => {
    const first = body(await call("decide", { choice: "Render PDFs", reason: "no vendor" }));
    body(await call("decide", { choice: "Use Stripe", reason: "fast", supersedes: first.id }));
    const byId = body(await call("timeline", { entity: first.id }));
    expect(byId.rows.map((row: { what: string }) => row.what)).toEqual([
      "Recorded a decision: Render PDFs",
      'Recorded a decision: Use Stripe (replaces "Render PDFs")',
    ]);
    const byName = body(await call("timeline", { entity: "stripe" }));
    expect(byName.rows).toHaveLength(1);
    const since = body(await call("timeline", { since: TEST_NOW }));
    expect(since.rows).toHaveLength(3);
    expect((await call("timeline")).text).toBe(
      'Pass "entity" (an ID or a name), "since" (a time), or both.',
    );
  });
});

describe("resources", () => {
  it("serve the goal, the current decisions, and the rules", async () => {
    body(await call("decide", { choice: "Use Stripe", reason: "fast" }));
    const read = async (uri: string) => {
      const [content] = (await client.readResource({ uri })).contents;
      return content !== undefined && "text" in content ? content.text : undefined;
    };
    expect(await read(RESOURCE_URIS.goal)).toBe(
      "Billing rewrite: Move invoicing to Stripe by January",
    );
    expect(JSON.parse(String(await read(RESOURCE_URIS.decisions))).rows).toEqual([
      expect.objectContaining({ choice: "Use Stripe", reason: "fast", by: "Ana" }),
    ]);
    expect(await read(RESOURCE_URIS.rules)).toContain(
      "An agent stops before changing credential files",
    );
  });
});
