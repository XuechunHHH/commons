// The Commons agent tools' contract: their names, what each does, and the
// shape of its arguments, from HLD section 9 "Agent tools (MCP)". The
// daemon's MCP server and the web app's built-in assistant both offer these
// tools, so both read them from here.

import { z } from "zod";
import {
  DEFAULT_FACT_SCOPE,
  FACT_SCOPES,
  SOURCE_KINDS,
  TASK_STATUSES,
  UPDATE_ISSUE_STATES,
} from "../events.js";

/** The default number of rows a read returns. */
export const DEFAULT_ROW_LIMIT = 20;

/** The most rows a read returns. */
export const MAX_ROW_LIMIT = 100;

/** Every Commons tool, in the order agents see them. */
export const TOOL_NAMES = [
  "brief",
  "recall",
  "why",
  "check",
  "remember",
  "decide",
  "work",
  "tasks",
  "claim",
  "release",
  "handoff",
  "timeline",
  "propose_update",
  "propose_skill",
] as const;

/** One of TOOL_NAMES. */
export type ToolName = (typeof TOOL_NAMES)[number];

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

/** Each tool's arguments, as zod shapes (the form MCP's `registerTool` takes). */
export const TOOL_ARGUMENTS = {
  brief: { limit },
  recall: {
    query: z.string().describe("Words to look for, such as 'tax rounding'"),
    as_of: time.optional(),
    limit,
  },
  why: {
    decision: z
      .string()
      .optional()
      .describe("A decision's ID, or words from its choice, such as 'Stripe invoices'"),
    source: z
      .string()
      .optional()
      .describe(
        "An imported GitHub, Notion, or folder item, such as github:owner/repo#9 or folder:docs/adr/0003.md",
      ),
    limit,
  },
  check: {
    decision: z
      .string()
      .optional()
      .describe(
        "A decision's ID, or words from its choice. Leave out decision and task to check every current decision",
      ),
    task: id
      .optional()
      .describe(
        "A task: checks the decisions of its work item and those resting on facts learned while doing it",
      ),
  },
  remember: {
    text: z.string().describe("The fact, in one or two sentences"),
    about: z.array(z.string()).optional().describe("Names of what the fact is about"),
    source: z
      .object({
        kind: z.enum(SOURCE_KINDS),
        ref: z
          .string()
          .describe(
            "For example src/tax.ts@3f2a1c, a URL, a command, or an imported item such as github:owner/repo#12 or folder:docs/adr/0003.md",
          ),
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
  decide: {
    choice: z.string().describe("What was decided"),
    reason: z.string().describe("Why"),
    supersedes: z
      .union([id, z.array(id).min(1)])
      .optional()
      .describe("The decision this one replaces, or a list of decisions"),
    based_on: z
      .array(z.string())
      .optional()
      .describe(
        "Facts the decision rests on, by id, and imported GitHub, Notion, or folder items, such as github:owner/repo#12, notion:<page id>, or folder:docs/adr/0003.md",
      ),
  },
  work: {
    filter: z
      .object({
        status: z.enum(["open", "closed", "all"]).optional(),
        text: z.string().optional().describe("Words in the title or goal"),
      })
      .optional(),
    limit,
  },
  tasks: {
    filter: z
      .object({
        status: z.enum([...TASK_STATUSES, "open", "all"]).optional(),
        work_item: id.optional(),
        text: z.string().optional().describe("Words in the title"),
      })
      .optional(),
    limit,
  },
  claim: {
    task: id,
    until: z
      .union([z.string(), z.number()])
      .describe('A duration such as "2h" or "90m", or an ISO 8601 time'),
  },
  release: { task: id },
  handoff: {
    task: id,
    done: z.string().describe("What you finished"),
    remaining: z.string().describe("What is left to do"),
  },
  timeline: {
    entity: z.string().optional().describe("An ID, or a name such as 'billing'"),
    since: time.optional(),
    limit,
  },
  propose_update: {
    target: z
      .string()
      .describe("The imported item, such as github:owner/repo#12 or notion:<row id>"),
    change: z
      .array(
        z.discriminatedUnion("op", [
          z.object({
            op: z.literal("set-state"),
            to: z.enum(UPDATE_ISSUE_STATES).describe("A GitHub issue's new state"),
          }),
          z.object({
            op: z.literal("set-status"),
            property: z.string().describe('The Notion row\'s status property, such as "Status"'),
            to: z.string().describe("An option the database already has, such as Done"),
          }),
          z.object({ op: z.literal("comment"), text: z.string().describe("One comment to add") }),
        ]),
      )
      .min(1)
      .max(2)
      .describe("At most one state or status change, and at most one comment"),
    reason: z.string().describe("One short line for the person who approves it"),
    because: z.array(id).optional().describe("The tasks, decisions, or facts behind it, by id"),
  },
  propose_skill: {
    name: z
      .string()
      .describe('The skill\'s name: lowercase letters, digits, and "-", such as release-notes'),
    description: z.string().describe("One line: what the skill is for"),
    body: z.string().describe("The skill's instructions, in markdown"),
  },
} satisfies Record<ToolName, z.ZodRawShape>;

/** What each tool does, as agents read it. */
export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  brief:
    "What changed in the project since you last called brief: new facts, decisions, tasks, claims, and open disagreements, and the open GitHub and Notion items in current milestones.",
  recall:
    "Facts, decisions, and imported GitHub and Notion items relevant to a query, matched by words, optionally as they stood at a past time.",
  why: "Why a decision was made: the chain of decisions it replaced, back to the first, with each step's reason, facts, and sources. Or, for an imported item such as github:owner/repo#9, the decisions, facts, and items that rest on it. It runs Cypher on the project graph.",
  check:
    "Call before acting on a decision or task. Returns what no longer holds, with sources. It checks the project's records, not the world: whether what a decision rests on was retracted, or after the decision had its content edited or was reopened (closing it is not a change), whether an agent or person recorded a later fact as contradicting a fact it rests on, and whether it rests on no evidence or only on agents' word.",
  remember:
    "Record a fact you learned. Every fact needs a source: a file and commit, a URL, or the command whose output showed it.",
  decide:
    "Record a decision with its reason. To change an earlier decision, pass its id as supersedes: the old one stays in the history.",
  work: "List work items with their open and finished task counts.",
  tasks: "List tasks with their status and live claims. By default, every task that is not done.",
  claim: "Claim a task so other agents pick something else. Claims last at most 7 days.",
  release: "Give back your claim on a task.",
  handoff: "Record what you finished on a task and what is left, for the next agent.",
  timeline:
    "How something changed over time: the events that name an entity (an ID or a name), or every event since a time.",
  propose_update:
    "Propose an update to an imported GitHub issue or PR, or a Notion row: close or reopen an issue, set a row's status to an existing option, and add one comment. A person must approve every update in Commons before anything is sent, and you cannot approve it. It never closes or merges a pull request, and never changes a title, a body, or any other field.",
  propose_skill:
    "Propose a skill (markdown instructions) for the project's agents. It is kept on this device only, as a proposal: a person reads it and shares it with commons share skill <id>, and you cannot share it. Nothing reaches teammates until then.",
};

// Core's event fields by the tool argument that carries them.
const ARGUMENT_NAMES: Record<string, string> = {
  "body.text": "text",
  "body.about": "about",
  "body.sources": "source",
  "body.choice": "choice",
  "body.reason": "reason",
  "body.supersedes": "supersedes",
  "body.basedOn": "based_on",
  "body.until": "until",
  "body.done": "done",
  "body.remaining": "remaining",
  "body.scope": "scope",
  "body.task": "task",
  "body.change": "change",
  "body.because": "because",
  agent: "agent",
};

/** The tool argument behind a path in an EventValidationError, such as `body.basedOn.0` -> `based_on.0`. */
export function argumentName(path: string): string {
  for (const [field, name] of Object.entries(ARGUMENT_NAMES)) {
    if (path === field || path.startsWith(`${field}.`)) {
      return name + path.slice(field.length);
    }
  }
  return path || "(event)";
}
