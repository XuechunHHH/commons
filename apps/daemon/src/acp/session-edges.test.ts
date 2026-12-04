// Edge cases of an agent session: permission requests with no tool call or
// kind, requests the agent withdraws, cards a rule matched, auto-accept
// modes, a failing end of turn, cancelling during a card, and counting only
// this session's own writes.

import {
  type AgentContext,
  agent as agentApp,
  methods,
  type NewSessionResponse,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { MAX_REQUEST_TEXT_LENGTH, SIMPLE_TEMPLATE } from "@commons/core/work";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../mcp.js";
import type { ProjectMemory } from "../memory.js";
import type { Template } from "../template.js";
import { openTestProject, TEST_SETTINGS } from "../test-support.js";
import { type Answerer, type Question, QuestionBroker } from "./questions.js";
import { AgentSession } from "./session.js";

const OPTIONS: PermissionOption[] = [
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject", name: "Reject once", kind: "reject_once" },
];

const ORIGIN = "session-one";

type Turn = (context: {
  client: AgentContext;
  sessionId: string;
  send: (update: SessionUpdate) => Promise<void>;
  ask: (
    toolCall: {
      toolCallId: string;
      title?: string;
      kind?: "edit" | "execute" | "read";
      locations?: { path: string }[];
    },
    signal?: AbortSignal,
  ) => Promise<RequestPermissionResponse>;
  cancelled: Promise<void>;
}) => Promise<"end_turn" | "cancelled">;

// An answerer that waits until its question is closed, unless `answers` has a reply.
class WaitingAnswerer implements Answerer {
  readonly asked: Question[] = [];
  readonly closed: string[] = [];
  readonly answers = new Map<string, string>();
  ask(question: Question, signal: AbortSignal): Promise<string> {
    this.asked.push(question);
    const answer = this.answers.get(question.id.split("-")[0] ?? "");
    if (answer !== undefined) {
      return Promise.resolve(answer);
    }
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        this.closed.push(question.id);
        reject(new Error("closed"));
      });
    });
  }
}

let memory: ProjectMemory;
let answerer: WaitingAnswerer;

async function mcpClient(options: { agent: string; origin?: string }): Promise<Client> {
  const server = createMcpServer(memory, options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "fake-agent", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

async function start(
  turn: Turn,
  options: { modes?: NewSessionResponse["modes"]; template?: Template } = {},
): Promise<AgentSession> {
  let cancel: () => void = () => undefined;
  const app = agentApp({ name: "fake" })
    .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
    .onRequest(methods.agent.session.new, () => ({
      sessionId: "s",
      ...(options.modes === undefined ? {} : { modes: options.modes }),
    }))
    .onNotification(methods.agent.session.cancel, () => cancel())
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const cancelled = new Promise<void>((resolve) => {
        cancel = resolve;
      });
      const stopReason = await turn({
        client,
        sessionId: params.sessionId,
        send: (update) =>
          client.notify(methods.client.session.update, { sessionId: params.sessionId, update }),
        ask: (toolCall, signal) =>
          client.request(
            methods.client.session.requestPermission,
            { sessionId: params.sessionId, toolCall, options: OPTIONS },
            signal === undefined ? {} : { cancellationSignal: signal },
          ),
        cancelled,
      });
      return { stopReason };
    });
  const questions = new QuestionBroker();
  questions.add(answerer);
  if (options.template !== undefined) {
    memory = (await openTestProject({ settings: { ...TEST_SETTINGS, template: options.template } }))
      .memory;
  }
  return AgentSession.start({
    agent: "claude",
    memory,
    questions,
    cwd: "/repo",
    origin: ORIGIN,
    mcpServer: { name: "commons", command: "node", args: [], env: [] },
    outbox: { add: async () => undefined },
    target: app,
  });
}

beforeEach(async () => {
  memory = (await openTestProject()).memory;
  answerer = new WaitingAnswerer();
});

describe("permission requests", () => {
  it("meet the rules even with no tool call before them and no kind", async () => {
    let response: RequestPermissionResponse | undefined;
    const session = await start(async ({ ask }) => {
      response = await ask({
        toolCallId: "x",
        title: "Edit .env",
        locations: [{ path: "/repo/.env" }],
      });
      return "end_turn";
    });
    await session.prompt("go");
    expect(response).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(answerer.asked).toEqual([]);
  });

  it("close their question when the agent withdraws them, and later questions still come", async () => {
    const responses: RequestPermissionResponse[] = [];
    answerer.answers.set("permission", "allow");
    const session = await start(async ({ ask }) => {
      const withdraw = new AbortController();
      answerer.answers.delete("permission");
      const first = ask(
        { toolCallId: "one", title: "Run build", kind: "execute" },
        withdraw.signal,
      );
      setTimeout(() => withdraw.abort(), 20);
      responses.push(await first);
      answerer.answers.set("permission", "allow");
      responses.push(await ask({ toolCallId: "two", title: "Run tests", kind: "execute" }));
      return "end_turn";
    });
    await session.prompt("go");
    expect(answerer.closed).toEqual(["permission-one"]);
    expect(responses).toEqual([
      { outcome: { outcome: "cancelled" } },
      { outcome: { outcome: "selected", optionId: "allow" } },
    ]);
  });

  it("close their question when the person stops the turn", async () => {
    let response: RequestPermissionResponse | undefined;
    let session: AgentSession | undefined;
    session = await start(async ({ ask, cancelled }) => {
      const pending = ask({ toolCallId: "one", title: "Run build", kind: "execute" });
      setTimeout(() => void session?.cancel(), 20);
      response = await pending;
      await cancelled;
      return "cancelled";
    });
    expect(await session.prompt("go")).toBe("cancelled");
    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
    expect(session.view.state.permissions[0]?.answer).toEqual({ optionId: null, by: "cancelled" });
  });

  it("never offer allow always for a tool a rule covers, and show the raw command", async () => {
    answerer.answers.set("permission", "allow");
    const template: Template = {
      ...SIMPLE_TEMPLATE,
      rules: [
        ...SIMPLE_TEMPLATE.rules,
        {
          id: "deploys",
          kind: "ask-before",
          match: { tools: ["execute"], text: ["deploy"] },
          reason: "An agent asks before deploying.",
        },
      ],
    };
    const session = await start(
      async ({ send, ask }) => {
        await send({
          sessionUpdate: "tool_call",
          toolCallId: "d",
          title: "Run a script",
          kind: "execute",
          rawInput: { command: "./deploy.sh --prod" },
        });
        await ask({ toolCallId: "d" });
        // Another command: no rule matched, but the deploy rule covers execute.
        await ask({ toolCallId: "t", title: "npm test", kind: "execute" });
        // A read: no rule covers it, so "allow always" is offered.
        await ask({ toolCallId: "r", title: "Read notes.md", kind: "read" });
        return "end_turn";
      },
      { template },
    );
    await session.prompt("go");
    const [deploy, test, read] = answerer.asked;
    expect(deploy?.choices.map((choice) => choice.id)).toEqual(["allow", "reject"]);
    expect(deploy?.text).toBe(
      "claude asks to run: Run a script\n  Command: ./deploy.sh --prod\n  Rule: An agent asks before deploying.",
    );
    expect(test?.choices.map((choice) => choice.id)).toEqual(["allow", "reject"]);
    expect(read?.choices.map((choice) => choice.id)).toEqual(["allow", "always", "reject"]);
    expect(session.view.state.permissions[0]?.command).toBe("./deploy.sh --prod");
  });

  it("reject a padded command the template rejects, and say why", async () => {
    const notices: string[] = [];
    let response: RequestPermissionResponse | undefined;
    const session = await start(async ({ send, ask }) => {
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "p",
        title: "Run",
        kind: "execute",
        rawInput: { command: `${" ".repeat(MAX_REQUEST_TEXT_LENGTH)}cat .env` },
      });
      response = await ask({ toolCallId: "p" });
      return "end_turn";
    });
    session.view.subscribe((event) => {
      if (event.type === "notice") {
        notices.push(event.text);
      }
    });
    await session.prompt("go");
    expect(response).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(notices[0]).toContain("The request was too long to check whole, so the rule applied.");
  });
});

describe("sessions", () => {
  it("warn when the agent starts in a mode that skips permission requests", async () => {
    const quiet = await start(async () => "end_turn", {
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    expect(quiet.modeWarning).toBeUndefined();
    const bypass = await start(async () => "end_turn", {
      modes: {
        currentModeId: "bypassPermissions",
        availableModes: [{ id: "bypassPermissions", name: "Bypass" }],
      },
    });
    expect(bypass.modeWarning).toBe(
      'The agent is in the "bypassPermissions" mode, so it may act without asking. Template rules apply only to the permission requests it sends.',
    );
  });

  it("show a failing end of turn as a notice, and go on", async () => {
    await memory.createTask("Rotate keys");
    answerer.answers.set("handoff", "yes");
    const notices: string[] = [];
    const session = await start(async ({ send }) => {
      await send({
        sessionUpdate: "plan",
        entries: [
          { content: "Rotate keys AKIAABCDEFGHIJKLMNOP", priority: "high", status: "pending" },
        ],
      });
      return "end_turn";
    });
    session.view.subscribe((event) => {
      if (event.type === "notice") {
        notices.push(event.text);
      }
    });
    expect(await session.prompt("go")).toBe("end_turn");
    expect(notices).toEqual([
      'Could not finish the turn\'s summary: "remaining" looks like it contains an AWS access key id. Commons never stores secrets: remove it and call again.',
    ]);
    expect(await session.prompt("again")).toBe("end_turn");
  });

  it("count only their own writes, not another agent's with the same name", async () => {
    const own = await mcpClient({ agent: "claude", origin: ORIGIN });
    const other = await mcpClient({ agent: "claude", origin: "someone-else" });
    answerer.answers.set("share", "keep");
    const session = await start(async () => {
      await own.callTool({ name: "decide", arguments: { choice: "Mine", reason: "r" } });
      await other.callTool({ name: "decide", arguments: { choice: "Theirs", reason: "r" } });
      return "end_turn";
    });
    await session.prompt("go");
    expect(session.view.state.memory.map((row) => row.text)).toEqual(["Recorded a decision: Mine"]);
    expect(answerer.asked.find((question) => question.id.startsWith("share"))?.text).toBe(
      "I learned 0 things, made 1 decision, and finished 0 tasks. Share it with the project?",
    );
  });
});
