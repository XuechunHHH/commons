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
import { MAX_ROW_LIMIT, showTime } from "@commons/core/tools";
import { decidePermission, rulesText } from "@commons/core/work";
import type { WrittenEvent } from "../event-writer.js";
import { MCP_SERVER_VERSION } from "../mcp.js";
import { withOrigin } from "../memory.js";
import type { SessionMemory } from "../remote-memory.js";
import { commandOf, pathsOf, ruleCoversTool } from "../template.js";
import { bestTaskMatch, draftHandoff } from "./plan.js";
import {
  PERMISSION_QUESTION_PREFIX,
  type QuestionBroker,
  SHARE_ALL,
  SHARE_KEEP,
  YES_NO,
} from "./questions.js";
import { SessionView } from "./view.js";

/** How long a claim offered from a plan step lasts. */
export const OFFERED_CLAIM = "2h";

/** The client name Commons gives agents. */
export const ACP_CLIENT_NAME = "commons";

/** How many current decisions, work items, and tasks the first prompt lists. */
export const CONTEXT_LIMITS = { decisions: 10, workItems: 10, tasks: 20 } as const;

/**
 * Session modes whose names say the agent acts without asking, such as
 * Claude Code's "bypassPermissions" and "acceptEdits". In those modes the
 * agent sends fewer permission requests, so template rules see fewer.
 */
const AUTO_ACCEPT_MODE = /bypass|accept|auto|yolo|dont.?ask|full.?access|never.?ask/i;

/** Where the person's share choices go until sync exists. */
export interface ShareOutbox {
  add(eventIds: readonly string[]): Promise<void>;
}

export type AgentSessionOptions = {
  agent: string;
  /** The project memory: this process's, or the one holding the project (`RemoteMemory`). */
  memory: SessionMemory;
  questions: QuestionBroker;
  cwd: string;
  mcpServer: McpServer;
  /**
   * The project's shared MCP servers this device approved (LLD-13), passed
   * next to Commons' own. An http one goes only to an agent that says it
   * takes http servers.
   */
  sharedMcpServers?: readonly McpServer[];
  outbox: ShareOutbox;
  /**
   * The tag this session's MCP connection gives its writes, so the session
   * counts only its own, not another agent's with the same name.
   */
  origin?: string;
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
  #modeWarning: string | undefined;
  /** The shared servers left out because the agent does not take their transport. */
  readonly unsupportedServers: string[] = [];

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
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
        this.#answerPermission(params, signal),
      );
    this.#connection = app.connect(options.target as Stream);
    this.#stopListening = options.memory.onWrite((written, description, origin) => {
      const mine =
        options.origin === undefined
          ? written.event.agent === options.agent
          : origin === options.origin;
      if (!mine) {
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
      clientInfo: { name: ACP_CLIENT_NAME, version: MCP_SERVER_VERSION },
    });
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      session.close();
      throw new AgentSessionError(
        `The agent speaks ACP version ${initialized.protocolVersion}, and Commons speaks version ${PROTOCOL_VERSION}.`,
      );
    }
    const takes = initialized.agentCapabilities?.mcpCapabilities;
    const shared = (options.sharedMcpServers ?? []).filter((server) => {
      const supported =
        !("type" in server) ||
        (server.type === "http" && takes?.http === true) ||
        (server.type === "sse" && takes?.sse === true);
      if (!supported) {
        session.unsupportedServers.push(server.name);
      }
      return supported;
    });
    const created = await agent.request(methods.agent.session.new, {
      cwd: options.cwd,
      mcpServers: [options.mcpServer, ...shared],
    });
    session.#sessionId = created.sessionId;
    const mode = created.modes?.currentModeId;
    if (mode !== undefined && AUTO_ACCEPT_MODE.test(mode)) {
      session.#modeWarning =
        `The agent is in the "${mode}" mode, so it may act without asking. ` +
        "Template rules apply only to the permission requests it sends.";
    }
    return session;
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  /** A warning to show before the first turn, when the agent's mode skips permission requests. */
  get modeWarning(): string | undefined {
    return this.#modeWarning;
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
    // A failure here, such as a handoff the store refuses, must not end the session.
    try {
      await withOrigin(this.#options.origin, () => this.#endOfTurn());
    } catch (error) {
      this.view.notice(`Could not finish the turn's summary: ${(error as Error).message}`);
    }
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
    const decisions = await memory.currentDecisions(CONTEXT_LIMITS.decisions);
    const work = await memory.work({ limit: CONTEXT_LIMITS.workItems });
    const tasks = await memory.tasks({ limit: CONTEXT_LIMITS.tasks });
    const server = this.#options.mcpServer.name;
    const lines = [
      `You are working in the Commons project "${settings.name}". Its memory is the "${server}" MCP server.`,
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
      `Use the ${server} tools: brief for what changed, recall before deciding, remember for facts (with a source), decide for decisions (with a reason), claim before you work on a task, and handoff when you stop.`,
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

  async #answerPermission(
    params: RequestPermissionRequest,
    requestSignal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    // The question closes if the turn ends, or the agent withdraws the
    // request. Read now, while this request's turn is current.
    const signal = AbortSignal.any([
      requestSignal,
      ...(this.#turn === undefined ? [] : [this.#turn.signal]),
    ]);
    const { toolCall, options } = params;
    const row = this.view.tool(toolCall.toolCallId);
    const title = toolCall.title ?? row?.title ?? "a tool call";
    const input = toolCall.rawInput ?? row?.input;
    const paths = [
      ...(toolCall.locations ?? row?.locations ?? []).map((location) => location.path),
      ...pathsOf(input),
    ];
    const command = commandOf(input);
    const tool = toolCall.kind ?? row?.kind;
    const rules = this.#options.memory.settings.template.rules;
    const decision = decidePermission(rules, { tool, title, paths, input });
    // "Allow always" is never offered when a rule matched, or when any rule
    // covers this tool: the agent would remember it and stop asking, so a
    // later request that an ask-before or always-reject rule would catch
    // would never reach Commons. A rule's answer always wins that way.
    const offered =
      decision.rule !== null || ruleCoversTool(rules, tool)
        ? options.filter((option) => option.kind !== "allow_always")
        : options;
    const card = {
      id: toolCall.toolCallId,
      title,
      ...(command === undefined ? {} : { command }),
      ...(paths.length === 0 ? {} : { paths: [...new Set(paths)] }),
      options: offered.map((option) => ({
        id: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    };
    if (decision.answer === "reject") {
      // Prefer reject_once, so a rule never makes the agent refuse a tool for good.
      const option =
        options.find((candidate) => candidate.kind === "reject_once") ??
        options.find((candidate) => candidate.kind === "reject_always");
      if (option !== undefined) {
        this.view.permission({
          ...card,
          answer: { optionId: option.optionId, by: "rule", rule: decision.rule.id },
        });
        const why =
          decision.failedClosed === "input-cut"
            ? " The request was too long to check whole, so the rule applied."
            : decision.failedClosed === "time-budget"
              ? " Checking the request took too long, so the rule applied."
              : "";
        // The notice names the tool call, so a page can show it on that row.
        this.view.notice(
          `The "${decision.rule.id}" rule rejected: ${title}. ${decision.rule.reason}${why} If you want it done, make the change yourself.`,
          toolCall.toolCallId,
        );
        return { outcome: { outcome: "selected", optionId: option.optionId } };
      }
    }
    // Before asking the person, let Commons finish what earlier updates
    // started, such as a claim offer. The agent waits for this answer, so
    // its writes after a permission request follow Commons' own; otherwise a
    // claim offer and the agent's next tool call race, and the memory rows
    // come out in either order. A rule's answer above never waits, and a
    // withdrawn request or an ended turn stops the wait.
    await settledOrAborted(Promise.allSettled([...this.#pending]), signal);
    if (signal.aborted) {
      this.view.permission({ ...card, answer: { optionId: null, by: "cancelled" } });
      return { outcome: { outcome: "cancelled" } };
    }
    this.view.permission(card);
    const details = [
      ...(command === undefined ? [] : [`\n  Command: ${command}`]),
      ...(card.paths === undefined ? [] : [`\n  Files: ${card.paths.join(", ")}`]),
      ...(decision.rule === null ? [] : [`\n  Rule: ${decision.rule.reason}`]),
    ].join("");
    const choice = await this.#options.questions.ask(
      {
        id: `${PERMISSION_QUESTION_PREFIX}${toolCall.toolCallId}`,
        text: `${this.#options.agent} asks to run: ${title}${details}`,
        choices: offered.map((option) => ({ id: option.optionId, label: option.name })),
      },
      signal,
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
    // Marked before any await, so a plan update that arrives meanwhile does not offer them again.
    for (const step of steps) {
      this.#offeredSteps.add(step.content);
    }
    const { memory, questions } = this.#options;
    // The offer closes when its turn ends, so a cancelled turn never leaves it open.
    const turnSignal = this.#turn?.signal;
    const open = (await memory.tasks({ status: "open", limit: MAX_ROW_LIMIT })).rows;
    for (const step of steps) {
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
      const answer = await questions.ask(
        {
          id: questions.nextId("claim"),
          text: `Plan step "${step.content}" matches the task "${task.title}".${held} Claim it for ${OFFERED_CLAIM}?`,
          choices: YES_NO,
        },
        turnSignal,
      );
      if (answer === "yes") {
        const claimed = await withOrigin(this.#options.origin, () =>
          memory.claim(this.#options.agent, { task: task.id, until: OFFERED_CLAIM }),
        );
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
        const open = (await memory.tasks({ status: "open", limit: MAX_ROW_LIMIT })).rows;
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

  // "I learned 3 things, made 1 decision, finished 1 task. Share these 5 items with the project?"
  // The question names every kind of item it would share.
  async #digest(): Promise<void> {
    const written = this.#written.splice(0);
    if (written.length === 0) {
      return;
    }
    const count = (test: (item: WrittenEvent) => boolean) => written.filter(test).length;
    const facts = count((item) => item.event.kind === "FactAdded");
    const decisions = count((item) => item.event.kind === "DecisionMade");
    const tasksFinished = count(
      (item) => item.event.kind === "TaskStatusChanged" && item.event.body.status === "done",
    );
    // Only what this turn did: a part with nothing in it is left out.
    const parts = [
      ...(facts > 0 ? [`learned ${plural(facts, "thing")}`] : []),
      ...(decisions > 0 ? [`made ${plural(decisions, "decision")}`] : []),
      ...(tasksFinished > 0 ? [`finished ${plural(tasksFinished, "task")}`] : []),
    ];
    const others: [string, number][] = [
      ["claimed", count((item) => item.event.kind === "Claimed")],
      ["released", count((item) => item.event.kind === "Released")],
    ];
    for (const [verb, number] of others) {
      if (number > 0) {
        parts.push(`${verb} ${plural(number, "task")}`);
      }
    }
    const handoffs = count((item) => item.event.kind === "HandedOff");
    if (handoffs > 0) {
      parts.push(`wrote ${plural(handoffs, "handoff")}`);
    }
    const rest =
      written.length -
      facts -
      decisions -
      tasksFinished -
      handoffs -
      others.reduce((sum, [, number]) => sum + number, 0);
    if (rest > 0) {
      parts.push(`recorded ${plural(rest, "other item")}`);
    }
    const last = parts.pop();
    const text =
      `I ${parts.length === 0 ? last : parts.length === 1 ? `${parts[0]} and ${last}` : `${parts.join(", ")}, and ${last}`}. ` +
      `Share ${written.length === 1 ? "it" : `these ${written.length} items`} with the project?`;
    this.view.emit({ type: "digest", facts, decisions, tasksFinished, text });
    const { questions, outbox } = this.#options;
    const answer = await questions.ask({
      id: questions.nextId("share"),
      text,
      // Keeping comes first, here and on the page (tenet 2, private by default).
      choices: [
        { id: SHARE_KEEP, label: "Keep on this device" },
        { id: SHARE_ALL, label: "Share all" },
      ],
    });
    if (answer === SHARE_ALL) {
      await outbox.add(written.map((item) => item.id));
      this.view.notice("Shared with the project. Private facts stay on this device.");
    } else {
      this.view.notice(
        "Kept on this device. Run `commons share` to share what your agents wrote later.",
      );
    }
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Resolves when `work` settles or `signal` aborts, whichever is first. */
function settledOrAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void work.then(done, done);
  });
}
