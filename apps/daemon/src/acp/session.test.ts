// A fake ACP agent sends a plan, thought chunks, tool calls with each status,
// and permission requests. The test checks the rendering model, the
// rule-based permission answers, the claim offer, the handoff draft, and the
// share digest.

import {
  type AgentApp,
  agent as agentApp,
  methods,
  type NewSessionRequest,
  type PromptRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../mcp.js";
import type { ProjectMemory } from "../memory.js";
import { openTestProject } from "../test-support.js";
import { type Answerer, type Question, QuestionBroker } from "./questions.js";
import { TerminalRenderer } from "./render.js";
import { AgentSession } from "./session.js";

const PERMISSION_OPTIONS = [
  { optionId: "allow", name: "Allow once", kind: "allow_once" as const },
  { optionId: "always", name: "Allow always", kind: "allow_always" as const },
  // reject_always comes first, so the test shows a rule still picks reject_once.
  { optionId: "never", name: "Reject always", kind: "reject_always" as const },
  { optionId: "reject", name: "Reject once", kind: "reject_once" as const },
];

type FakeRecord = {
  sessionNew?: NewSessionRequest;
  prompts: PromptRequest[];
  permissions: Record<string, RequestPermissionResponse>;
  /** The tool call whose permission request is waiting for an answer. */
  asking?: string;
};

// The fake agent's one turn. `mcp` is its MCP client for the Commons server.
function fakeAgent(record: FakeRecord, mcp: () => Client): AgentApp {
  return agentApp({ name: "fake" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: false, sse: false } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      record.sessionNew = params;
      return { sessionId: "session-1" };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      record.prompts.push(params);
      const send = (update: SessionUpdate) =>
        client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
      const ask = async (toolCallId: string) => {
        record.asking = toolCallId;
        record.permissions[toolCallId] = await client.request(
          methods.client.session.requestPermission,
          { sessionId: params.sessionId, toolCall: { toolCallId }, options: PERMISSION_OPTIONS },
        );
      };
      await send({
        sessionUpdate: "plan",
        entries: [
          { content: "Speed up the parser", priority: "high", status: "in_progress" },
          { content: "Write the benchmark", priority: "medium", status: "pending" },
        ],
      });
      await send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Looking at" },
      });
      await send({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: " the parser" },
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read parser.ts",
        kind: "read",
        status: "pending",
        locations: [{ path: "/repo/src/parser.ts", line: 10 }],
      });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: "read-1",
        status: "in_progress",
      });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: "read-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "export function parse()" } }],
      });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "test-1",
        title: "npm test",
        kind: "execute",
        status: "in_progress",
      });
      await send({ sessionUpdate: "tool_call_update", toolCallId: "test-1", status: "failed" });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "env-1",
        title: "Edit .env",
        kind: "edit",
        status: "pending",
        locations: [{ path: "/repo/.env" }],
      });
      await ask("env-1");
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "edit-1",
        title: "Edit parser.ts",
        kind: "edit",
        status: "pending",
        content: [
          { type: "diff", path: "/repo/src/parser.ts", oldText: "a\nb", newText: "a\nc\nd" },
        ],
      });
      await ask("edit-1");
      await send({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed" });
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "decide-1",
        name: "mcp__commons__decide",
        title: "mcp__commons__decide",
        kind: "other",
        status: "in_progress",
      });
      await mcp().callTool({
        name: "decide",
        arguments: { choice: "Cache parsed tokens", reason: "Parsing is 70% of the time" },
      });
      await send({
        sessionUpdate: "tool_call_update",
        toolCallId: "decide-1",
        status: "completed",
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Parser " },
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "is faster." },
      });
      await send({
        sessionUpdate: "plan",
        entries: [
          { content: "Speed up the parser", priority: "high", status: "completed" },
          { content: "Write the benchmark", priority: "medium", status: "pending" },
        ],
      });
      return { stopReason: "end_turn" };
    });
}

// Answers every question from a script and remembers what was asked.
class ScriptedAnswerer implements Answerer {
  readonly asked: Question[] = [];
  /** Until set, a claim offer stays open until its question closes. */
  holdClaims = false;
  async ask(question: Question, signal: AbortSignal): Promise<string> {
    this.asked.push(question);
    if (this.holdClaims && question.id.startsWith("claim")) {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const kind = question.id.split("-")[0];
    if (kind === "permission") {
      return "allow";
    }
    return kind === "share" ? "share" : "yes";
  }
}

let memory: ProjectMemory;
let record: FakeRecord;
let answerer: ScriptedAnswerer;
let shared: string[];
let session: AgentSession;
let output: string;
let parserTask: string;
let mcpClient: Client;

async function startSession(sessionMemory: ProjectMemory): Promise<AgentSession> {
  const questions = new QuestionBroker();
  questions.add(answerer);
  return AgentSession.start({
    agent: "claude",
    memory: sessionMemory,
    questions,
    cwd: "/repo",
    mcpServer: { name: "commons", command: "/usr/bin/node", args: ["cli.js", "mcp"], env: [] },
    outbox: {
      add: async (ids) => {
        shared.push(...ids);
      },
    },
    target: fakeAgent(record, () => mcpClient),
  });
}

beforeEach(async () => {
  memory = (await openTestProject()).memory;
  await memory.decide(undefined, { choice: "Use Stripe invoices", reason: "PDFs took 4 days" });
  const workItem = await memory.openWorkItem("Performance");
  parserTask = (await memory.createTask("Parser speed", workItem.id)).id;
  await memory.createTask("Webhook retries", workItem.id);
  const server = createMcpServer(memory, { agent: "claude" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  mcpClient = new Client({ name: "fake-agent", version: "0.0.0" });
  await mcpClient.connect(clientSide);
  record = { prompts: [], permissions: {} };
  answerer = new ScriptedAnswerer();
  shared = [];
  session = await startSession(memory);
  output = "";
  const renderer = new TerminalRenderer((text) => {
    output += text;
  });
  session.view.subscribe((event) => renderer.render(event));
});

describe("AgentSession", () => {
  it("passes the Commons MCP server in session/new", () => {
    expect(record.sessionNew).toEqual({
      cwd: "/repo",
      mcpServers: [{ name: "commons", command: "/usr/bin/node", args: ["cli.js", "mcp"], env: [] }],
    });
  });

  it("sends the goal, current decisions, open work, and rules with the first prompt only", async () => {
    expect(await session.prompt("Make the parser faster")).toBe("end_turn");
    const first = record.prompts[0]?.prompt[0];
    const text = first?.type === "text" ? first.text : "";
    expect(text).toContain("Goal: Move invoicing to Stripe by January");
    expect(text).toContain("- Use Stripe invoices (2026-12-04, Ana): PDFs took 4 days");
    expect(text).toContain("  - task: Parser speed (todo)");
    expect(text).toContain("An agent stops before changing credential files");
    expect(text.endsWith("---\n\nMake the parser faster")).toBe(true);
    await session.prompt("Now the benchmark");
    expect(record.prompts[1]?.prompt).toEqual([{ type: "text", text: "Now the benchmark" }]);
  });

  it("builds the rendering model from the session updates", async () => {
    await session.prompt("Make the parser faster");
    const { state } = session.view;
    expect(state.plan.map((entry) => entry.status)).toEqual(["completed", "pending"]);
    expect(state.thinking).toBe("Looking at the parser");
    expect(state.messages).toEqual(["Parser is faster."]);
    const tools = Object.fromEntries(state.tools.map((row) => [row.id, row]));
    expect(tools["read-1"]).toMatchObject({
      status: "completed",
      kind: "read",
      output: "export function parse()",
      locations: [{ path: "/repo/src/parser.ts", line: 10 }],
    });
    expect(tools["test-1"]?.status).toBe("failed");
    expect(tools["edit-1"]?.diffs).toEqual([{ path: "/repo/src/parser.ts", added: 2, removed: 1 }]);
    expect(tools["decide-1"]).toMatchObject({ memory: true, status: "completed" });
    expect(state.memory.map((row) => row.text)).toEqual([
      "Claimed a task until 2026-12-04 14:00 UTC",
      "Recorded a decision: Cache parsed tokens",
      "Handed off: done Speed up the parser",
    ]);
    expect(state.stopReason).toBe("end_turn");
  });

  it("records a slow claim before the agent's writes after its next permission request", async () => {
    // The claim write takes longer than the agent's next steps, so without
    // the wait the decision row would come first every time.
    const slow = new Proxy(memory, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === "claim" && typeof value === "function") {
          return async (...args: unknown[]) => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return value.apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const slowSession = await startSession(slow);
    await slowSession.prompt("Make the parser faster");
    expect(slowSession.view.state.memory.map((row) => row.text)).toEqual([
      "Claimed a task until 2026-12-04 14:00 UTC",
      "Recorded a decision: Cache parsed tokens",
      "Handed off: done Speed up the parser",
    ]);
  });

  it("answers a rule's permission at once while a claim offer is open, and cancels a waiting one", async () => {
    answerer.holdClaims = true;
    const turn = session.prompt("Make the parser faster");
    await vi.waitFor(() => expect(record.asking).toBe("edit-1"));
    expect(record.permissions["env-1"]).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    });
    await session.cancel();
    await turn;
    expect(record.permissions["edit-1"]).toEqual({ outcome: { outcome: "cancelled" } });
    const asked = answerer.asked.filter((question) => question.id.startsWith("permission"));
    expect(asked).toEqual([]);
    const cards = Object.fromEntries(session.view.state.permissions.map((card) => [card.id, card]));
    expect(cards["edit-1"]?.answer).toEqual({ optionId: null, by: "cancelled" });
  });

  it("answers a credential change from the template rule, and asks the person otherwise", async () => {
    await session.prompt("Make the parser faster");
    expect(record.permissions["env-1"]).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    });
    expect(record.permissions["edit-1"]).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    const asked = answerer.asked.filter((question) => question.id.startsWith("permission"));
    expect(asked.map((question) => question.id)).toEqual(["permission-edit-1"]);
    // The template covers edits, so "allow always" is not offered: the agent would
    // stop asking, and a later credential edit would never reach the rule.
    expect(asked[0]?.choices.map((choice) => choice.label)).toEqual([
      "Allow once",
      "Reject always",
      "Reject once",
    ]);
    const cards = Object.fromEntries(session.view.state.permissions.map((card) => [card.id, card]));
    expect(cards["env-1"]?.answer).toEqual({
      optionId: "reject",
      by: "rule",
      rule: "credential-files",
    });
    expect(cards["edit-1"]?.answer).toEqual({ optionId: "allow", by: "person" });
    expect(output).toContain('The "credential-files" rule rejected: Edit .env.');
  });

  it("offers a claim when a plan step matching a task goes in progress", async () => {
    await session.prompt("Make the parser faster");
    const offers = answerer.asked.filter((question) => question.id.startsWith("claim"));
    expect(offers.map((question) => question.text)).toEqual([
      'Plan step "Speed up the parser" matches the task "Parser speed". Claim it for 2h?',
    ]);
    const [task] = (await memory.tasks({ text: "parser" })).rows;
    expect(task?.claims).toEqual([expect.objectContaining({ mine: true, by: "Ana" })]);
    expect(session.claimedTasks).toEqual([{ id: parserTask, title: "Parser speed" }]);
  });

  it("drafts a handoff from the pending steps, and asks what to share", async () => {
    const events: unknown[] = [];
    session.view.subscribe((event) => events.push(event));
    await session.prompt("Make the parser faster");
    expect(events).toContainEqual({
      type: "handoff_draft",
      task: parserTask,
      done: "Speed up the parser",
      remaining: "Write the benchmark",
      recorded: true,
    });
    const handoffs = (await memory.timeline({ entity: parserTask })).rows.filter(
      (row) => row.kind === "HandedOff",
    );
    expect(handoffs).toHaveLength(1);
    const digest = answerer.asked.find((question) => question.id.startsWith("share"));
    expect(digest?.text).toBe(
      "I learned 0 things, made 1 decision, finished 0 tasks, claimed 1 task, and wrote 1 handoff. Share these 3 items with the project?",
    );
    expect(shared).toHaveLength(3);
    expect(output).toContain(
      "Handoff recorded. Done: Speed up the parser. Remaining: Write the benchmark",
    );
  });

  it("renders the turn for the terminal", async () => {
    await session.prompt("Make the parser faster");
    expect(output).toContain(
      "  Plan:\n    [>] Speed up the parser (high)\n    [ ] Write the benchmark (medium)\n",
    );
    expect(output).toContain("  Thinking... (run with --show-thinking to see it)\n");
    expect(output).toContain("  ok  [read] Read parser.ts  /repo/src/parser.ts:10\n");
    expect(output).toContain("  ERR [execute] npm test\n");
    expect(output).toContain("        /repo/src/parser.ts: +2 -1\n");
    expect(output).toContain("  ok  [memory] commons decide\n");
    expect(output).toContain("  Memory: Recorded a decision: Cache parsed tokens\n");
    expect(output).toContain("Parser is faster.\n");
    expect(output).toContain("  Turn ended: end turn\n");
  });
});
