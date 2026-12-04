// The Commons MCP server: the tools and resources from HLD section 9, "Agent
// tools (MCP)". One server serves one agent connection. Results are JSON
// with row limits, and errors say how to fix the call.

import { DEFAULT_FACT_SCOPE, FACT_SCOPES, SOURCE_KINDS, TASK_STATUSES } from "@commons/core";
import { rulesText } from "@commons/core/work";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DEFAULT_ROW_LIMIT,
  MAX_ROW_LIMIT,
  type ProjectMemory,
  ToolError,
  withOrigin,
} from "./memory.js";

/** The MCP server name agents see, so Claude Code names tools `mcp__commons__<tool>`. */
export const MCP_SERVER_NAME = "commons";

/** The server version reported to agents. */
export const MCP_SERVER_VERSION = "0.0.0";

/** The brief cursor of agents started without --agent. They share it. */
export const UNNAMED_AGENT = "unnamed";

/** Every tool the server registers. */
export const TOOL_NAMES = [
  "brief",
  "recall",
  "remember",
  "decide",
  "work",
  "tasks",
  "claim",
  "release",
  "handoff",
  "timeline",
] as const;

/** The resources the server exposes. */
export const RESOURCE_URIS = {
  goal: "commons://project/goal",
  decisions: "commons://project/decisions",
  rules: "commons://project/rules",
} as const;

const id = z.string().describe("An ID: 64 lowercase hex characters");
const limit = z
  .number()
  .int()
  .min(1)
  .max(MAX_ROW_LIMIT)
  .optional()
  .describe(`Most rows to return, ${DEFAULT_ROW_LIMIT} by default, at most ${MAX_ROW_LIMIT}`);
const time = z
  .union([z.string(), z.number()])
  .describe("An ISO 8601 time such as 2026-12-04T15:00:00Z, or epoch milliseconds");

/** Builds an MCP server for one agent over a project's memory. */
export function createMcpServer(
  memory: ProjectMemory,
  options: { agent?: string; origin?: string } = {},
): McpServer {
  const agent = options.agent;
  // Every write from this connection is tagged with its origin.
  const run = (work: () => Promise<unknown>) => runTool(() => withOrigin(options.origin, work));
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      instructions:
        `Project memory for "${memory.settings.name}". Call brief first. ` +
        "Record facts with remember (always with a source) and decisions with decide (always with a reason). " +
        "Claim a task before working on it, and hand it off when you stop.\n" +
        `Project rules:\n${rulesText(memory.settings.template)}`,
    },
  );

  server.registerTool(
    "brief",
    {
      description:
        "What changed in the project since you last called brief: new facts, decisions, tasks, claims, and open disagreements.",
      inputSchema: { limit },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    (args) => run(() => memory.brief(agent ?? UNNAMED_AGENT, args.limit)),
  );

  server.registerTool(
    "recall",
    {
      description:
        "Facts and decisions relevant to a query, matched by words, optionally as they stood at a past time.",
      inputSchema: {
        query: z.string().describe("Words to look for, such as 'tax rounding'"),
        as_of: time.optional(),
        limit,
      },
      annotations: { readOnlyHint: true },
    },
    (args) => run(() => memory.recall(args.query, args.as_of, args.limit)),
  );

  server.registerTool(
    "remember",
    {
      description:
        "Record a fact you learned. Every fact needs a source: a file and commit, a URL, or the command whose output showed it.",
      inputSchema: {
        text: z.string().describe("The fact, in one or two sentences"),
        about: z.array(z.string()).optional().describe("Names of what the fact is about"),
        source: z
          .object({
            kind: z.enum(SOURCE_KINDS),
            ref: z.string().describe("For example src/tax.ts@3f2a1c, a URL, or a command"),
          })
          .describe("Where the fact came from"),
        scope: z
          .enum(FACT_SCOPES)
          .optional()
          .describe(
            `Who the fact is for: "${DEFAULT_FACT_SCOPE}" (the default) keeps it to you, "project" is for the whole project`,
          ),
        task: id.optional().describe("The task you learned it while doing"),
      },
    },
    (args) =>
      run(async () => {
        const written = await memory.remember(agent, {
          text: args.text,
          source: args.source,
          ...(args.about === undefined ? {} : { about: args.about }),
          ...(args.task === undefined ? {} : { task: args.task }),
          ...(args.scope === undefined ? {} : { scope: args.scope }),
        });
        return {
          id: written.id,
          recorded: written.description,
          scope: args.scope ?? DEFAULT_FACT_SCOPE,
        };
      }),
  );

  server.registerTool(
    "decide",
    {
      description:
        "Record a decision with its reason. To change an earlier decision, pass its id as supersedes: the old one stays in the history.",
      inputSchema: {
        choice: z.string().describe("What was decided"),
        reason: z.string().describe("Why"),
        supersedes: z
          .union([id, z.array(id).min(1)])
          .optional()
          .describe("The decision this one replaces, or a list of decisions"),
        based_on: z.array(id).optional().describe("Facts the decision rests on"),
      },
    },
    (args) =>
      run(async () => {
        const written = await memory.decide(agent, {
          choice: args.choice,
          reason: args.reason,
          ...(args.supersedes === undefined
            ? {}
            : {
                supersedes: Array.isArray(args.supersedes) ? args.supersedes : [args.supersedes],
              }),
          ...(args.based_on === undefined ? {} : { basedOn: args.based_on }),
        });
        return { id: written.id, recorded: written.description };
      }),
  );

  server.registerTool(
    "work",
    {
      description: "List work items with their open and finished task counts.",
      inputSchema: {
        filter: z
          .object({
            status: z.enum(["open", "closed", "all"]).optional(),
            text: z.string().optional().describe("Words in the title or goal"),
          })
          .optional(),
        limit,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() =>
        memory.work({
          ...(args.filter?.status === undefined ? {} : { status: args.filter.status }),
          ...(args.filter?.text === undefined ? {} : { text: args.filter.text }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        }),
      ),
  );

  server.registerTool(
    "tasks",
    {
      description:
        "List tasks with their status and live claims. By default, every task that is not done.",
      inputSchema: {
        filter: z
          .object({
            status: z.enum([...TASK_STATUSES, "open", "all"]).optional(),
            work_item: id.optional(),
            text: z.string().optional().describe("Words in the title"),
          })
          .optional(),
        limit,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() =>
        memory.tasks({
          ...(args.filter?.status === undefined ? {} : { status: args.filter.status }),
          ...(args.filter?.work_item === undefined ? {} : { workItem: args.filter.work_item }),
          ...(args.filter?.text === undefined ? {} : { text: args.filter.text }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        }),
      ),
  );

  server.registerTool(
    "claim",
    {
      description: "Claim a task so other agents pick something else. Claims last at most 7 days.",
      inputSchema: {
        task: id,
        until: z
          .union([z.string(), z.number()])
          .describe('A duration such as "2h" or "90m", or an ISO 8601 time'),
      },
    },
    (args) =>
      run(async () => {
        const written = await memory.claim(agent, { task: args.task, until: args.until });
        return { claim: written.id, recorded: written.description };
      }),
  );

  server.registerTool(
    "release",
    {
      description: "Give back your claim on a task.",
      inputSchema: { task: id },
    },
    (args) =>
      run(async () => {
        const written = await memory.release(agent, { task: args.task });
        return { released: written.map((item) => item.claim) };
      }),
  );

  server.registerTool(
    "handoff",
    {
      description: "Record what you finished on a task and what is left, for the next agent.",
      inputSchema: {
        task: id,
        done: z.string().describe("What you finished"),
        remaining: z.string().describe("What is left to do"),
      },
    },
    (args) =>
      run(async () => {
        const written = await memory.handoff(agent, args);
        return { id: written.id, recorded: written.description };
      }),
  );

  server.registerTool(
    "timeline",
    {
      description:
        "How something changed over time: the events that name an entity (an ID or a name), or every event since a time.",
      inputSchema: {
        entity: z.string().optional().describe("An ID, or a name such as 'billing'"),
        since: time.optional(),
        limit,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() =>
        memory.timeline({
          ...(args.entity === undefined ? {} : { entity: args.entity }),
          ...(args.since === undefined ? {} : { since: args.since }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        }),
      ),
  );

  server.registerResource(
    "goal",
    RESOURCE_URIS.goal,
    { title: "Project goal", mimeType: "text/plain" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/plain",
          text: `${memory.settings.name}: ${memory.settings.goal}`,
        },
      ],
    }),
  );

  server.registerResource(
    "decisions",
    RESOURCE_URIS.decisions,
    { title: "Current decisions", mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await memory.currentDecisions(MAX_ROW_LIMIT)),
        },
      ],
    }),
  );

  server.registerResource(
    "rules",
    RESOURCE_URIS.rules,
    { title: "Template rules", mimeType: "text/plain" },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "text/plain", text: rulesText(memory.settings.template) },
      ],
    }),
  );

  return server;
}

// Runs a tool and turns its value or ToolError into an MCP result. Other
// errors are reported without their details, which could hold project data.
async function runTool(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const value = await work();
    return { content: [{ type: "text", text: JSON.stringify(value) }] };
  } catch (error) {
    if (error instanceof ToolError) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    return {
      content: [
        {
          type: "text",
          text: `Commons failed to run this tool (${(error as Error).name}). Try again; if it keeps failing, report it.`,
        },
      ],
      isError: true,
    };
  }
}
