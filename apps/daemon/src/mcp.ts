// The Commons MCP server: the tools and resources from HLD section 9, "Agent
// tools (MCP)". One server serves one agent connection. Results are JSON
// with row limits, and errors say how to fix the call.

import { DEFAULT_FACT_SCOPE, type SharedSkillView } from "@commons/core";
import {
  COMMONS_MCP_SERVER_NAME,
  SKILL_PROMPT_PREFIX,
  SKILL_RESOURCE_PREFIX,
} from "@commons/core/setup";
import { MAX_ROW_LIMIT, TOOL_ARGUMENTS, TOOL_DESCRIPTIONS, TOOL_NAMES } from "@commons/core/tools";
import { rulesText } from "@commons/core/work";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type CallToolResult,
  ErrorCode,
  GetPromptRequestSchema,
  type GetPromptResult,
  ListPromptsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { type ProjectMemory, ToolError, withOrigin } from "./memory.js";
import { PACKAGE_VERSION } from "./package-dir.js";

/** The MCP server name agents see, so Claude Code names tools `mcp__commons__<tool>`. */
export const MCP_SERVER_NAME = COMMONS_MCP_SERVER_NAME;

/** The server version reported to agents: the package's own. */
export const MCP_SERVER_VERSION = PACKAGE_VERSION;

/** The brief cursor of agents started without --agent. They share it. */
export const UNNAMED_AGENT = "unnamed";

/** Every tool the server registers: core's shared tool contract. */
export { TOOL_NAMES };

/** The resources the server exposes. */
export const RESOURCE_URIS = {
  goal: "commons://project/goal",
  decisions: "commons://project/decisions",
  rules: "commons://project/rules",
} as const;

/** The URI template of the shared skills' resources (LLD-13), one per skill. */
export const SKILL_RESOURCE_TEMPLATE = `${SKILL_RESOURCE_PREFIX}{name}`;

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
        "To learn why a decision was made, call why. " +
        "Before acting on a decision or task, call check: it returns what no longer holds, with sources. " +
        "Record facts with remember (always with a source) and decisions with decide (always with a reason). " +
        "Claim a task before working on it, and hand it off when you stop. " +
        "To change a GitHub issue or a Notion row, call propose_update: a person approves every update before Commons sends it. " +
        `The project's shared skills are MCP prompts named ${SKILL_PROMPT_PREFIX}<name> and resources ${SKILL_RESOURCE_PREFIX}<name>; brief lists them. ` +
        "To suggest a new skill, call propose_skill: a person shares it.\n" +
        `Project rules:\n${rulesText(memory.settings.template)}`,
    },
  );

  server.registerTool(
    "brief",
    {
      description: TOOL_DESCRIPTIONS.brief,
      inputSchema: TOOL_ARGUMENTS.brief,
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    (args) => run(() => memory.brief(agent ?? UNNAMED_AGENT, args.limit)),
  );

  server.registerTool(
    "recall",
    {
      description: TOOL_DESCRIPTIONS.recall,
      inputSchema: TOOL_ARGUMENTS.recall,
      annotations: { readOnlyHint: true },
    },
    (args) => run(() => memory.recall(args.query, args.as_of, args.limit)),
  );

  server.registerTool(
    "why",
    {
      description: TOOL_DESCRIPTIONS.why,
      inputSchema: TOOL_ARGUMENTS.why,
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() =>
        memory.why({
          ...(args.decision === undefined ? {} : { decision: args.decision }),
          ...(args.source === undefined ? {} : { source: args.source }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        }),
      ),
  );

  server.registerTool(
    "check",
    {
      description: TOOL_DESCRIPTIONS.check,
      inputSchema: TOOL_ARGUMENTS.check,
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() =>
        memory.check({
          ...(args.decision === undefined ? {} : { decision: args.decision }),
          ...(args.task === undefined ? {} : { task: args.task }),
        }),
      ),
  );

  server.registerTool(
    "remember",
    {
      description: TOOL_DESCRIPTIONS.remember,
      inputSchema: TOOL_ARGUMENTS.remember,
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
      description: TOOL_DESCRIPTIONS.decide,
      inputSchema: TOOL_ARGUMENTS.decide,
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
      description: TOOL_DESCRIPTIONS.work,
      inputSchema: TOOL_ARGUMENTS.work,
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
      description: TOOL_DESCRIPTIONS.tasks,
      inputSchema: TOOL_ARGUMENTS.tasks,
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
      description: TOOL_DESCRIPTIONS.claim,
      inputSchema: TOOL_ARGUMENTS.claim,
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
      description: TOOL_DESCRIPTIONS.release,
      inputSchema: TOOL_ARGUMENTS.release,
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
      description: TOOL_DESCRIPTIONS.handoff,
      inputSchema: TOOL_ARGUMENTS.handoff,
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
      description: TOOL_DESCRIPTIONS.timeline,
      inputSchema: TOOL_ARGUMENTS.timeline,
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

  server.registerTool(
    "propose_update",
    {
      description: TOOL_DESCRIPTIONS.propose_update,
      inputSchema: TOOL_ARGUMENTS.propose_update,
    },
    (args) =>
      run(async () => {
        const written = await memory.proposeUpdate(agent, {
          target: args.target,
          change: args.change,
          reason: args.reason,
          ...(args.because === undefined ? {} : { because: args.because }),
        });
        return {
          id: written.id,
          recorded: written.description,
          needs: "a person's approval in the web app's Updates tab",
        };
      }),
  );

  server.registerTool(
    "propose_skill",
    {
      description: TOOL_DESCRIPTIONS.propose_skill,
      inputSchema: TOOL_ARGUMENTS.propose_skill,
    },
    (args) =>
      run(async () => {
        const written = await memory.proposeSkill(agent, args);
        return {
          id: written.id,
          recorded: `Proposed the skill ${args.name}`,
          needs: `a person to share it: commons share skill ${written.id}`,
        };
      }),
  );

  registerSkills(server, memory);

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

// The shared skills (LLD-13): each one an MCP prompt `skill:<name>` and a
// resource `commons://skills/<name>`, read from the project on every list
// and get, so a skill shared during the session shows at the next list.
function registerSkills(server: McpServer, memory: ProjectMemory): void {
  const byName = async (name: string): Promise<SharedSkillView | undefined> =>
    (await memory.sharedSkills()).find((skill) => skill.name === name);
  server.server.registerCapabilities({ prompts: {} });
  server.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: (await memory.sharedSkills()).map((skill) => ({
      name: `${SKILL_PROMPT_PREFIX}${skill.name}`,
      title: skill.name,
      description: skill.description,
    })),
  }));
  server.server.setRequestHandler(
    GetPromptRequestSchema,
    async (request): Promise<GetPromptResult> => {
      const { name } = request.params;
      const skill = name.startsWith(SKILL_PROMPT_PREFIX)
        ? await byName(name.slice(SKILL_PROMPT_PREFIX.length))
        : undefined;
      if (skill === undefined) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `No shared skill has the prompt name "${name}". List the prompts to see them.`,
        );
      }
      return {
        description: skill.description,
        messages: [{ role: "user", content: { type: "text", text: skill.body } }],
      };
    },
  );
  server.registerResource(
    "skill",
    new ResourceTemplate(SKILL_RESOURCE_TEMPLATE, {
      list: async () => ({
        resources: (await memory.sharedSkills()).map((skill) => ({
          uri: `${SKILL_RESOURCE_PREFIX}${skill.name}`,
          name: skill.name,
          description: skill.description,
          mimeType: "text/markdown",
        })),
      }),
    }),
    { title: "Shared skill", mimeType: "text/markdown" },
    async (uri, variables) => {
      const skill = await byName(String(variables.name));
      if (skill === undefined) {
        throw new McpError(ErrorCode.InvalidParams, `No shared skill is at ${uri.href}.`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: skill.body }] };
    },
  );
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
