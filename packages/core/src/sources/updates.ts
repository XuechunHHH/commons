// Proposed updates to GitHub and Notion (LLD-12): the small set of changes
// Commons may ever send, how a proposal is checked before it is written,
// the proposals Commons makes itself when a linked task changes status, and
// what a person approving one reads. Nothing here sends anything: a person
// approves each proposal, and a sender (`sendGitHubUpdate`,
// `sendNotionUpdate`) runs only for an approved one.
//
// A task links to a source item when its TaskCreated `source.ref` is a
// source reference such as `github:owner/repo#9` or `notion:<row id>`.

import { compareCodeUnits } from "../canonical.js";
import {
  type EventBody,
  isWebSourceSystem,
  MAX_NAME_LENGTH,
  MAX_UPDATE_COMMENT_LENGTH,
  type TaskStatus,
  UPDATE_STATE_OPS,
} from "../events.js";
import { EVENT_ID_PATTERN } from "../ids.js";
import {
  OPEN_UPDATE_PROPOSAL_STATES,
  type Projector,
  type SourceItemView,
  type TaskView,
  type UpdateChange,
  type UpdateProposalView,
} from "../projector.js";
import { scrubSecrets } from "../tools/secrets.js";
import { formatSourceRef, parseSourceRef } from "./ids.js";
import { cutText, SOURCE_SYSTEM_NAMES } from "./item.js";
import { MAX_OPEN_UPDATE_PROPOSALS, updateChangeKey } from "./proposal-rules.js";

export { MAX_OPEN_UPDATE_PROPOSALS, updateChangeKey };

/** The body of an `UpdateProposed`. */
export type UpdateProposalBody = EventBody<"UpdateProposed">;

/** The most updates one device sends in a minute. */
export const MAX_UPDATE_SENDS_PER_MINUTE = 20;

/** The longest piece of a decision's choice that an automatic comment quotes. */
export const MAX_COMMENT_CHOICE_LENGTH = 200;

/** The most decisions an automatic comment lists. */
export const MAX_COMMENT_DECISIONS = 5;

/** How much of a target or ID a refusal message quotes. */
const MAX_QUOTED_LENGTH = 80;

/** How much of a task's title an automatic proposal's reason quotes. */
const MAX_REASON_TITLE_LENGTH = 120;

/** The longest proposal reason: one short line. */
export const MAX_UPDATE_REASON_LENGTH = MAX_NAME_LENGTH;

/** The kinds of source item each change may target. */
export const UPDATE_TARGET_TYPES = {
  // GitHub: only an issue's state; a PR is never closed or merged.
  "set-state": ["issue"],
  "set-status": ["row"],
  comment: ["issue", "pull", "row", "page"],
} as const satisfies Record<UpdateChange["op"], readonly string[]>;

/**
 * The hidden marker a GitHub comment ends with, so a sender that crashed
 * between the send and recording it finds the comment and does not post it
 * again.
 */
export function githubProposalMarker(proposal: string): string {
  return `<!-- commons:proposal:${proposal} -->`;
}

/** The short marker a Notion comment ends with: Notion has no hidden text. */
export function notionProposalMarker(proposal: string): string {
  return `commons:${proposal.slice(0, 8)}`;
}

/**
 * A comment with every secret shape replaced by the placeholder, as a
 * proposal holds it and as a sender sends it: the scrub runs both times.
 */
export function scrubUpdateComment(text: string): string {
  return scrubSecrets(text).text;
}

/** What a proposal asks for, as `prepareUpdateProposal` takes it. */
export type UpdateProposalInput = {
  /** A source reference such as `github:owner/repo#9`, or the item's entity ID. */
  target: string;
  change: UpdateChange[];
  reason: string;
  because?: string[];
};

/** A checked proposal body, or why it is refused, in words for the proposer. */
export type PreparedProposal =
  | { ok: true; body: UpdateProposalBody; item: SourceItemView }
  | { ok: false; message: string };

/** The proposals that are still open: proposed, or approved and not yet sent. */
export async function openUpdateProposals(projector: Projector): Promise<UpdateProposalView[]> {
  return (await projector.updateProposals()).filter((proposal) =>
    OPEN_UPDATE_PROPOSAL_STATES.includes(proposal.state),
  );
}

/**
 * Checks a proposal against the project before it is written: the target
 * is an imported item; each change is one this item can take (a PR is
 * never closed, a title or body never changes); no open proposal has the
 * same change; fewer than MAX_OPEN_UPDATE_PROPOSALS are open; and each
 * `because` is a visible task, decision, or fact. The comment is scrubbed
 * of secrets. The Projector applies the same rules, so a proposal written
 * anyway has no effect.
 */
export async function prepareUpdateProposal(
  projector: Projector,
  input: UpdateProposalInput,
): Promise<PreparedProposal> {
  const found = await resolveTarget(projector, input.target);
  if (found === null) {
    return {
      ok: false,
      message: `No imported GitHub or Notion item is "${cutText(input.target, MAX_QUOTED_LENGTH)}". Name it as github:owner/repo#12 or notion:<page id>, and import it first.`,
    };
  }
  if (!isWebSourceSystem(found.system)) {
    return {
      ok: false,
      message: "Commons only reads a local folder, so it proposes no updates to one.",
    };
  }
  const item = { ...found, system: found.system };
  if (input.change.length === 0 || input.change.length > 2) {
    return {
      ok: false,
      message: "Propose one state or status change, one comment, or one of each.",
    };
  }
  const ops = input.change.map((change) => change.op);
  if (new Set(ops).size !== ops.length) {
    return { ok: false, message: "Propose at most one state or status change and one comment." };
  }
  const change: UpdateChange[] = [];
  for (const wanted of input.change) {
    if (wanted.op !== "comment" && wanted.op !== UPDATE_STATE_OPS[item.system]) {
      return {
        ok: false,
        message:
          item.system === "github"
            ? 'A GitHub item takes {op: "set-state", to: "open" | "closed"} or a comment.'
            : 'A Notion row takes {op: "set-status", property, to} or a comment.',
      };
    }
    if (!(UPDATE_TARGET_TYPES[wanted.op] as readonly string[]).includes(item.type)) {
      return {
        ok: false,
        message:
          wanted.op === "set-state" && item.type === "pull"
            ? "Commons never closes, reopens, or merges a pull request. Propose a comment instead."
            : `A ${item.type} can't take ${wanted.op}. Commons changes only an issue's state, a Notion row's status, and adds comments.`,
      };
    }
    if (wanted.op === "comment") {
      const text = scrubUpdateComment(wanted.text).trim();
      if (text === "") {
        return { ok: false, message: "The comment is empty." };
      }
      if (text.length > MAX_UPDATE_COMMENT_LENGTH) {
        return {
          ok: false,
          message: `A comment is at most ${MAX_UPDATE_COMMENT_LENGTH} characters. Shorten it.`,
        };
      }
      change.push({ op: "comment", text });
    } else if (wanted.op === "set-state") {
      if (item.state === wanted.to) {
        return { ok: false, message: `${formatSourceRef(item)} is already ${wanted.to}.` };
      }
      change.push({ op: "set-state", to: wanted.to });
    } else {
      if (wanted.property !== NOTION_STATUS_PROPERTY || wanted.to.trim() === "") {
        return {
          ok: false,
          message: `A Notion change sets only the row's "${NOTION_STATUS_PROPERTY}" property, to an option its database has.`,
        };
      }
      if (item.state === wanted.to) {
        return { ok: false, message: `${formatSourceRef(item)} is already ${wanted.to}.` };
      }
      change.push({ op: "set-status", property: wanted.property, to: wanted.to });
    }
  }
  const reason = input.reason.replace(/\s+/g, " ").trim();
  if (reason === "") {
    return { ok: false, message: "Give a reason: one short line the person approving reads." };
  }
  const because = [...new Set(input.because ?? [])];
  const known = await reasonIds(projector);
  const unknown = because.find((id) => !EVENT_ID_PATTERN.test(id) || !known.has(id));
  if (unknown !== undefined) {
    return {
      ok: false,
      message: `No task, decision, or fact has id "${cutText(unknown, MAX_QUOTED_LENGTH)}". Call tasks or recall to find its id.`,
    };
  }
  const open = await openUpdateProposals(projector);
  const key = updateChangeKey(item.id, change);
  if (open.some((proposal) => updateChangeKey(proposal.target, proposal.change) === key)) {
    return {
      ok: false,
      message: `An open proposal already makes this change to ${formatSourceRef(item)}. A person approves or dismisses it first.`,
    };
  }
  if (open.length >= MAX_OPEN_UPDATE_PROPOSALS) {
    return {
      ok: false,
      message: `The project has ${MAX_OPEN_UPDATE_PROPOSALS} open proposals, the most it keeps. Approve or dismiss some first.`,
    };
  }
  return {
    ok: true,
    item,
    body: {
      target: item.id,
      system: item.system,
      externalId: item.externalId,
      baseUpdatedAt: item.updatedAt,
      ...(item.state === null ? {} : { baseState: item.state }),
      change,
      ...(because.length === 0 ? {} : { because }),
      reason: cutText(reason, MAX_UPDATE_REASON_LENGTH),
    },
  };
}

async function resolveTarget(projector: Projector, target: string): Promise<SourceItemView | null> {
  if (EVENT_ID_PATTERN.test(target)) {
    return projector.sourceItem(target);
  }
  const ref = parseSourceRef(target.trim());
  return ref === null
    ? null
    : projector.sourceItem(await projector.sourceItemId(ref.system, ref.externalId));
}

async function reasonIds(projector: Projector): Promise<Set<string>> {
  const [tasks, decisions, facts] = await Promise.all([
    projector.tasks(),
    projector.decisions(),
    projector.facts(),
  ]);
  return new Set([...tasks, ...decisions, ...facts].map((node) => node.id));
}

/** The source item a task links to: the one its `source.ref` names, if it is imported. */
export async function linkedSourceItem(
  projector: Projector,
  task: Pick<TaskView, "source">,
): Promise<SourceItemView | null> {
  const ref = task.source === null ? null : parseSourceRef(task.source.ref);
  if (ref === null) {
    return null;
  }
  return projector.sourceItem(await projector.sourceItemId(ref.system, ref.externalId));
}

/**
 * The Notion status options each task status maps to, by name, in order.
 * A row's status is set only to an option the database already has.
 */
export const NOTION_STATUS_NAMES = {
  todo: ["Not started", "To do", "To-do", "Todo", "Backlog"],
  doing: ["In progress", "Doing", "Started"],
  blocked: ["Blocked"],
  done: ["Done", "Complete", "Completed"],
} as const satisfies Record<TaskStatus, readonly string[]>;

/**
 * The status property an automatic Notion proposal sets: Notion's default
 * name for it. A row whose status property has another name is refused at
 * send time, never changed in another property.
 */
export const NOTION_STATUS_PROPERTY = "Status";

// Task statuses as an automatic comment says them.
const STATUS_WORDS: Record<TaskStatus, string> = {
  todo: "to do",
  doing: "in progress",
  blocked: "blocked",
  done: "done",
};

/**
 * The proposal Commons makes itself when a task's status changes (LLD-12),
 * or null. It runs on the device that wrote the status change, right after
 * it. A task linked to a GitHub issue that becomes done proposes closing
 * the issue, and one reopened proposes reopening a closed issue. A task
 * linked to a Notion row proposes the row's matching status option, by
 * name, from the options the database's rows show (NOTION_STATUS_NAMES),
 * and makes no proposal when none matches. A PR gets none.
 *
 * The comment is a template: the task's title, who changed it, and the
 * choices of the decisions linked to it, each cut short. It quotes nothing
 * from the item or any other imported text, so a crafted issue cannot put
 * words in it.
 */
export async function automaticUpdateProposal(
  projector: Projector,
  change: { task: string; status: TaskStatus; author: string },
): Promise<UpdateProposalBody | null> {
  const task = (await projector.tasks()).find((candidate) => candidate.id === change.task);
  if (task === undefined) {
    return null;
  }
  const item = await linkedSourceItem(projector, task);
  if (item === null) {
    return null;
  }
  let stateChange: UpdateChange | null = null;
  if (item.system === "github" && item.type === "issue") {
    const to = change.status === "done" ? "closed" : "open";
    stateChange = item.state === to ? null : { op: "set-state", to };
  } else if (item.system === "notion" && item.type === "row") {
    const option = await matchingNotionOption(projector, item, change.status);
    stateChange =
      option === null || option === item.state
        ? null
        : { op: "set-status", property: NOTION_STATUS_PROPERTY, to: option };
  }
  if (stateChange === null) {
    return null;
  }
  const decisions = await taskDecisions(projector, task.id, item.id);
  const names = new Map((await projector.members()).map((member) => [member.id, member.name]));
  const who = names.get(change.author) ?? change.author;
  const lines = [
    `"${quoteSafely(cutText(task.title, MAX_NAME_LENGTH))}" is ${STATUS_WORDS[change.status]} in Commons, set by ${quoteSafely(cutText(who, MAX_NAME_LENGTH))}.`,
  ];
  if (decisions.length > 0) {
    lines.push("", "Decisions:");
    for (const decision of decisions.slice(0, MAX_COMMENT_DECISIONS)) {
      lines.push(
        `- ${quoteSafely(cutText(decision.choice.replace(/\s+/g, " "), MAX_COMMENT_CHOICE_LENGTH))}`,
      );
    }
  }
  const prepared = await prepareUpdateProposal(projector, {
    target: item.id,
    change: [
      stateChange,
      { op: "comment", text: cutText(lines.join("\n"), MAX_UPDATE_COMMENT_LENGTH) },
    ],
    reason: `Task "${cutText(task.title, MAX_REASON_TITLE_LENGTH)}" is ${STATUS_WORDS[change.status]}`,
    because: [task.id, ...decisions.map((decision) => decision.id)],
  });
  return prepared.ok ? prepared.body : null;
}

// An @mention such as @ana or @org/team, and a bare link.
const MENTION = /@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9_.-]+)?/g;
const LINK = /\b(?:https?:\/\/|www\.)[^\s`<>]+/gi;

/**
 * Text an automatic comment quotes (a task title, a decision's choice, a
 * name), made inert for GitHub: each @mention and each bare link goes in
 * backticks, so posting the comment notifies no one and links nowhere. A
 * backtick in the text becomes an apostrophe first, so nothing escapes the
 * code span. The person approving sees exactly this text.
 */
export function quoteSafely(text: string): string {
  return text
    .replaceAll("`", "'")
    .replace(LINK, (link) => `\`${link}\``)
    .replace(MENTION, (mention, offset: number, whole: string) =>
      // Not an email address, and not inside a link already quoted.
      /[A-Za-z0-9._%+-]$/.test(whole.slice(0, offset)) || insideCode(whole, offset)
        ? mention
        : `\`${mention}\``,
    );
}

// Whether `offset` is inside a backtick span of `text`.
function insideCode(text: string, offset: number): boolean {
  return (text.slice(0, offset).match(/`/g)?.length ?? 0) % 2 === 1;
}

// The current decisions linked to a task: based on a fact learned while
// doing it, or on the item it links to. Oldest first.
async function taskDecisions(projector: Projector, task: string, item: string) {
  const learned = new Set(
    (await projector.facts()).filter((fact) => fact.task === task).map((fact) => fact.id),
  );
  const current = new Set(await projector.currentDecisions());
  return (await projector.decisions())
    .filter(
      (decision) =>
        current.has(decision.id) &&
        (decision.basedOnSources.includes(item) || decision.basedOn.some((id) => learned.has(id))),
    )
    .sort((a, b) => a.at - b.at || compareCodeUnits(a.id, b.id));
}

// The option of the row's database a task status maps to, spelled as the
// database spells it, or null: the states its rows show are its options.
async function matchingNotionOption(
  projector: Projector,
  item: SourceItemView,
  status: TaskStatus,
): Promise<string | null> {
  const options = new Set<string>();
  for (const row of await projector.sourceItems()) {
    if (
      row.system === "notion" &&
      row.type === "row" &&
      row.state !== null &&
      (row.id === item.id ||
        (item.parentExternalId !== null && row.parentExternalId === item.parentExternalId))
    ) {
      options.add(row.state);
    }
  }
  for (const name of NOTION_STATUS_NAMES[status]) {
    const found = [...options].find((option) => option.toLowerCase() === name.toLowerCase());
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}

/**
 * One change as the person approving it reads it, such as
 * "State: open → closed", "Status: In progress → Done", or the comment. The
 * "from" is the state the proposal was made against.
 */
export function describeUpdateChange(
  change: UpdateChange,
  base: { baseState: string | null } | null,
): string {
  const from = base?.baseState ?? "?";
  switch (change.op) {
    case "set-state":
      return `State: ${from} → ${change.to}`;
    case "set-status":
      return `${change.property}: ${from} → ${change.to}`;
    case "comment":
      return `Comment: ${change.text}`;
  }
}

/** A proposal with the item it targets, for a list a person approves from. */
export type UpdateProposalRow = {
  proposal: UpdateProposalView;
  /** The item, or null when it is not visible (retracted, or not imported here). */
  item: SourceItemView | null;
  /** The item as agents cite it, such as `github:owner/repo#9`. */
  ref: string;
  /** Its system's name, such as "GitHub". */
  systemName: string;
  /** Each change in words (`describeUpdateChange`). */
  changes: string[];
};

/** Every proposal that counts, newest first, with its item and its changes in words. */
export async function updateProposalRows(
  projector: Projector,
  options: { open?: boolean } = {},
): Promise<UpdateProposalRow[]> {
  const proposals =
    options.open === true
      ? await openUpdateProposals(projector)
      : await projector.updateProposals();
  const rows: UpdateProposalRow[] = [];
  for (const proposal of [...proposals].reverse()) {
    const item = await projector.sourceItem(proposal.target);
    rows.push({
      proposal,
      item,
      ref: formatSourceRef({ system: proposal.system, externalId: proposal.externalId }),
      systemName: SOURCE_SYSTEM_NAMES[proposal.system],
      changes: proposal.change.map((change) => describeUpdateChange(change, proposal)),
    });
  }
  return rows;
}
