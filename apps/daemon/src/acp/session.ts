// One agent session over ACP, with Commons as the client (HLD section 9,
// "Agent sessions over ACP"). It starts the session with the Commons MCP
// server, sends the project's context with the first prompt, feeds session
// updates to the view, answers permission requests from template rules or
// the person, offers claims for plan steps that match tasks, and drafts a
// handoff and the share digest when a turn ends.

import {
  type AgentApp,
  type ClientConnection,
  client,
  type McpServer,
  methods,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type Stream,
} from "@agentclientprotocol/sdk";
import type { WrittenEvent } from "../event-writer.js";
import type { ProjectMemory } from "../memory.js";
import { matchPermissionRule, rulesText } from "../template.js";
import { showTime } from "../time.js";
import { bestTaskMatch, draftHandoff } from "./plan.js";
import { type QuestionBroker, YES_NO } from "./questions.js";
import { SessionView } from "./view.js";

/** How long a claim offered from a plan step lasts. */
export const OFFERED_CLAIM = "2h";

/** The client name Commons gives agents. */
export const ACP_CLIENT_NAME = "commons";

/** Where the person's share choices go until sync exists (LLD-04). */
export interface ShareOutbox {
  add(eventIds: readonly string[]): Promise<void>;
}

export type AgentSessionOptions = {
  agent: string;
  memory: ProjectMemory;
  questions: QuestionBroker;
  cwd: string;
  mcpServer: McpServer;
  outbox: ShareOutbox;
  /** The ACP agent: a stdio stream to an adapter process, or an in-process app in tests. */
  target: Stream | AgentApp;
};

/** Thrown when the agent cannot start a session. */
export class AgentSessionError extends Error {
  override readonly name = "AgentSessionError";
}

export class AgentSession {
  readonly view: SessionView;
  readonly #options: AgentSessionOptions;
  readonly #connection: ClientConnection;
  #sessionId: string | undefined;
  #firstPrompt = true;
  #turn: AbortController | undefined;
  /** Plan steps already matched, so each offer is made once. */
  readonly #offeredSteps = new Set<string>();
  readonly #offeredTasks = new Set<string>();
  /** Tasks claimed in this session, in order. */
  readonly claimedTasks: { id: string; title: string }[] = [];
  /** Work offered or done while the turn runs, awaited before the turn's summary. */
  #pending: Promise<unknown>[] = [];
  /** Memory writes in this session. */
  readonly #written: WrittenEvent[] = [];
  readonly #stopListening: () => void;

  private constructor(options: AgentSessionOptions) {
    this.#options = options;
    this.view = new SessionView(options.agent, options.memory.settings.id);
    const app = client({ name: ACP_CLIENT_NAME })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (params.sessionId !== this.#sessionId) {
          return;
        }
        this.view.apply(params.update);
        if (params.update.sessionUpdate === "plan") {
          this.#pending.push(this.#offerClaims());
        }
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) =>
        this.#answerPermission(params),
      );
    this.#connection = app.connect(options.target as Stream);
    this.#stopListening = options.memory.onWrite((written, description) => {
      if (written.event.agent !== options.agent) {
        return;
      }
      this.#written.push(written);
      this.view.memoryAction(written.id, written.event.kind, description);
    });
  }

  /** Initializes the agent and opens a session with the Commons MCP server. */
  static async start(options: AgentSessionOptions): Promise<AgentSession> {
    const session = new AgentSession(options);
    const agent = session.#connection.agent;
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: ACP_CLIENT_NAME, version: "0.0.0" },
    });
    const mcp = initialized.agentCapabilities?.mcpCapabilities;
    if ("type" in options.mcpServer && options.mcpServer.type === "http" && mcp?.http !== true) {
      throw new AgentSessionError("The agent does not accept HTTP MCP servers.");
    }
    const created = await agent.request(methods.agent.session.new, {
      cwd: options.cwd,
      mcpServers: [options.mcpServer],
    });
    session.#sessionId = created.sessionId;
    return session;
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  /** Runs one prompt turn and resolves with the stop reason, after the turn's summary. */
  async prompt(text: string): Promise<string> {
    const sessionId = this.#requireSession();
    const full = this.#firstPrompt ? `${await this.context()}\n\n---\n\n${text}` : text;
    this.#firstPrompt = false;
    this.#turn = new AbortController();
    this.view.prompt(text);
    let reason: string;
    try {
      const response = await this.#connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: full }],
      });
      reason = response.stopReason;
    } finally {
      this.#turn.abort();
      this.#turn = undefined;
    }
    await this.#settle();
    this.view.stop(reason);
    await this.#endOfTurn();
    return reason;
  }

  /** Cancels the running turn, as the stop button does. */
  async cancel(): Promise<void> {
    const sessionId = this.#sessionId;
    if (sessionId === undefined || this.#turn === undefined) {
      return;
    }
    this.#turn.abort();
    await this.#connection.agent.notify(methods.agent.session.cancel, { sessionId });
  }

  /** Closes the connection to the agent. */
  close(): void {
    this.#stopListening();
    this.#connection.close();
  }

  /** The project's context, sent with the first prompt. */
  async context(): Promise<string> {
    const { memory } = this.#options;
    const settings = memory.settings;
    const decisions = await memory.currentDecisions(10);
    const work = await memory.work({ limit: 10 });
    const tasks = await memory.tasks({ limit: 20 });
    const lines = [
      `You are working in the Commons project "${settings.name}". Its memory is the "commons" MCP server.`,
      `Goal: ${settings.goal || "(not set)"}`,
      "",
      "Current decisions:",
      ...(decisions.rows.length === 0
        ? ["- none yet"]
        : decisions.rows.map(
            (row) => `- ${row.choice} (${row.date}, ${row.by}): ${row.reason} [${row.id}]`,
          )),
      "",
      "Open work:",
      ...(work.rows.length === 0
        ? ["- no open work items"]
        : work.rows.map((row) => `- ${row.title} [${row.id}]`)),
      ...tasks.rows.map((row) => {
        const claims = row.claims
          .map((claim) => `claimed by ${claim.by} until ${claim.until}`)
          .join(", ");
        return `  - task: ${row.title} (${row.status}${claims === "" ? "" : `, ${claims}`}) [${row.id}]`;
      }),
      "",
      "Project rules:",
      rulesText(settings.template),
      "",
      "Use the commons tools: brief for what changed, recall before deciding, remember for facts (with a source), decide for decisions (with a reason), claim before you work on a task, and handoff when you stop.",
    ];
    return lines.join("\n");
  }

  #requireSession(): string {
    if (this.#sessionId === undefined) {
      throw new AgentSessionError("The session has not started.");
    }
    return this.#sessionId;
  }

  async #settle(): Promise<void> {
    while (this.#pending.length > 0) {
      const pending = this.#pending;
      this.#pending = [];
      await Promise.allSettled(pending);
    }
  }

  async #answerPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const { toolCall, options } = params;
    const row = this.view.tool(toolCall.toolCallId);
    const title = toolCall.title ?? row?.title ?? "a tool call";
    const card = {
      id: toolCall.toolCallId,
      title,
      options: options.map((option) => ({
        id: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    };
    const match = matchPermissionRule(this.#options.memory.settings.template.rules, {
      kind: toolCall.kind ?? row?.kind,
      title,
      paths: (toolCall.locations ?? row?.locations ?? []).map((location) => location.path),
      input: toolCall.rawInput,
    });
    if (match !== undefined && match.answer !== "ask") {
      const kinds = match.answer === "reject" ? ["reject_once", "reject_always"] : ["allow_once"];
      const option = options.find((candidate) => kinds.includes(candidate.kind));
      if (option !== undefined) {
        this.view.permission({
          ...card,
          answer: { optionId: option.optionId, by: "rule", rule: match.rule.id },
        });
        this.view.notice(
          match.answer === "reject"
            ? `The "${match.rule.id}" rule rejected: ${title}. ${match.rule.text} If you want it done, do it yourself or tell the agent.`
            : `The "${match.rule.id}" rule allowed: ${title}.`,
        );
        return { outcome: { outcome: "selected", optionId: option.optionId } };
      }
    }
    this.view.permission(card);
    const choice = await this.#options.questions.ask(
      {
        id: `permission-${toolCall.toolCallId}`,
        text: `${this.#options.agent} asks to run: ${title}${match === undefined ? "" : ` (rule: ${match.rule.text})`}`,
        choices: options.map((option) => ({ id: option.optionId, label: option.name })),
      },
      this.#turn?.signal,
    );
    if (choice === undefined) {
      this.view.permission({ ...card, answer: { optionId: null, by: "cancelled" } });
      return { outcome: { outcome: "cancelled" } };
    }
    this.view.permission({ ...card, answer: { optionId: choice, by: "person" } });
    return { outcome: { outcome: "selected", optionId: choice } };
  }

  // A plan step that goes in progress and matches an open task offers a claim.
  async #offerClaims(): Promise<void> {
    const steps = this.view.state.plan.filter(
      (entry) => entry.status === "in_progress" && !this.#offeredSteps.has(entry.content),
    );
    if (steps.length === 0) {
      return;
    }
    const { memory, questions } = this.#options;
    const open = (await memory.tasks({ status: "open", limit: 100 })).rows;
    for (const step of steps) {
      this.#offeredSteps.add(step.content);
      const task = bestTaskMatch(
        step.content,
        open.filter((candidate) => !this.#offeredTasks.has(candidate.id)),
      );
      if (task === undefined) {
        continue;
      }
      this.#offeredTasks.add(task.id);
      const others = task.claims.filter((claim) => !claim.mine);
      const held =
        others.length === 0
          ? ""
          : ` It is claimed by ${others.map((claim) => claim.by).join(", ")}.`;
      const answer = await questions.ask({
        id: questions.nextId("claim"),
        text: `Plan step "${step.content}" matches the task "${task.title}".${held} Claim it for ${OFFERED_CLAIM}?`,
        choices: YES_NO,
      });
      if (answer === "yes") {
        const claimed = await memory.claim(this.#options.agent, {
          task: task.id,
          until: OFFERED_CLAIM,
        });
        if (claimed.event.kind === "Claimed") {
          this.view.notice(`Claimed "${task.title}" until ${showTime(claimed.event.body.until)}.`);
        }
        this.claimedTasks.push({ id: task.id, title: task.title });
      }
    }
  }

  async #endOfTurn(): Promise<void> {
    const { memory, questions } = this.#options;
    const draft = draftHandoff(this.view.state.plan);
    if (draft !== undefined) {
      let task = this.claimedTasks.at(-1);
      if (task === undefined) {
        const open = (await memory.tasks({ status: "open", limit: 100 })).rows;
        const steps = this.view.state.plan.filter((entry) => entry.status !== "completed");
        for (const step of steps) {
          const match = bestTaskMatch(step.content, open);
          if (match !== undefined) {
            task = { id: match.id, title: match.title };
            break;
          }
        }
      }
      let recorded = false;
      if (task !== undefined) {
        const answer = await questions.ask({
          id: questions.nextId("handoff"),
          text: `Steps are still pending. Record a handoff on "${task.title}"?\n  Done: ${draft.done}\n  Remaining: ${draft.remaining}`,
          choices: YES_NO,
        });
        if (answer === "yes") {
          await memory.handoff(this.#options.agent, { task: task.id, ...draft });
          recorded = true;
        }
      }
      this.view.emit({ type: "handoff_draft", task: task?.id ?? null, ...draft, recorded });
    }
    await this.#digest();
  }

  // "I learned 3 things, made 1 decision, finished 1 task. Share them with the project?"
  async #digest(): Promise<void> {
    const written = this.#written.splice(0);
    const facts = written.filter((item) => item.event.kind === "FactAdded").length;
    const decisions = written.filter((item) => item.event.kind === "DecisionMade").length;
    const tasksFinished = written.filter(
      (item) => item.event.kind === "TaskStatusChanged" && item.event.body.status === "done",
    ).length;
    if (written.length === 0) {
      return;
    }
    const text =
      `I learned ${plural(facts, "thing")}, made ${plural(decisions, "decision")}, ` +
      `finished ${plural(tasksFinished, "task")}. Share them with the project?`;
    this.view.emit({ type: "digest", facts, decisions, tasksFinished, text });
    const { questions, outbox } = this.#options;
    const answer = await questions.ask({
      id: questions.nextId("share"),
      text,
      choices: [
        { id: "share", label: "Share all" },
        { id: "keep", label: "Keep on this device" },
      ],
    });
    if (answer === "share") {
      await outbox.add(written.map((item) => item.id));
      this.view.notice("Queued to share. They stay on this device until sync arrives (LLD-04).");
    }
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
