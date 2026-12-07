// Reads a work item file into plain data, without looking at any project.
// See format.ts for the shape. Hand-written files may leave out every
// marker; such items are new.

import type { TaskStatus } from "../events.js";
import { EVENT_ID_PATTERN } from "../ids.js";
import { oneLine } from "../workitems/text.js";
import { sectionKey } from "../workitems/view.js";
import {
  CONTINUATION_INDENT,
  CURRENT_RULES,
  closesFenceBy,
  FORMAT_1,
  FORMAT_1_RULES,
  ITEM_MARKER_INDENT,
  isDecisionsHeading,
  isTasksHeading,
  MARKDOWN_FORMAT,
  MARKER_PREFIX,
  MAX_MARKDOWN_LENGTH,
  type Marker,
  normalizeText,
  parseMarker,
  type StructureRules,
  SUB_ITEM_PREFIX,
} from "./format.js";

/** A problem found while reading a file, with its 1-based line number. */
export type MarkdownIssue = { line: number; message: string };

/** Thrown when a file cannot be read or imported. The message lists every problem. */
export class MarkdownImportError extends Error {
  override readonly name = "MarkdownImportError";
  readonly issues: readonly MarkdownIssue[];

  constructor(issues: readonly MarkdownIssue[]) {
    super(
      `cannot import the file: ${issues.map((issue) => `line ${issue.line}: ${issue.message}`).join("; ")}`,
    );
    this.issues = issues;
  }
}

/** A decision as a file states it. */
export type ParsedDecision = {
  line: number;
  id: string | null;
  /** IDs from the marker. */
  supersedes: string[];
  choice: string;
  reason: string | null;
  /** The text of each `replaces:` line, for a hand-written decision without a marker. */
  replaces: string[];
};

/** What a marker says the file last saw: an event ID, or null if the marker does not say. */
export type Seen = string | null;

/** A task as a file states it. */
export type ParsedTask = {
  line: number;
  id: string | null;
  title: string;
  status: TaskStatus;
  note: string | null;
  /** The status event the file last saw (`seen`). */
  seen: Seen;
  /** The title event the file last saw (`named`). */
  named: Seen;
};

/**
 * A text section as a file states it. `heading` has single spaces. `fact` is
 * the section's latest fact when the file was written.
 */
export type ParsedSection = { line: number; heading: string; text: string; fact: Seen };

/** A work item file as plain data. Texts are normalized (see normalizeText). */
export type ParsedWorkItem = {
  id: string | null;
  status: "open" | "closed" | null;
  /** The title event the file last saw (`named`). */
  named: Seen;
  /** The markdown format the file was exported as, or null for a hand-written file. */
  format: number | null;
  title: string;
  /** The title's line. */
  titleLine: number;
  goal: string;
  sections: ParsedSection[];
  decisions: ParsedDecision[];
  tasks: ParsedTask[];
  /** Lines that were left out, and why. */
  warnings: MarkdownIssue[];
};

// `literal` is true inside a code fence that closes: such a line is text,
// never structure, and is not unescaped.
type Line = { number: number; text: string; literal: boolean };

/**
 * Reads a work item file.
 *
 * @throws MarkdownImportError if the file is too long, has no `# ` title, or
 *   has a marker with a malformed ID
 */
export function parseWorkItem(markdown: string): ParsedWorkItem {
  const parsed = parseWith(markdown, undefined);
  if (parsed.format !== FORMAT_1) {
    return parsed;
  }
  // A marker without `format` was written either by format 1, or by the
  // first exports with today's indentation rules (#24), which wrote no
  // `format` either. Read it both ways (an explicit `format=1` reads the
  // same both ways): if they agree, the file means one
  // thing; if not, importing it could change its structure, so refuse.
  let today: ParsedWorkItem | undefined;
  try {
    today = parseWith(markdown, CURRENT_RULES);
  } catch {
    today = undefined;
  }
  if (today === undefined || shapeOf(today) !== shapeOf(parsed)) {
    throw new MarkdownImportError([
      {
        line: parsed.titleLine,
        message:
          "this file was exported by an older Commons and can be read two ways; export the work item again, then edit",
      },
    ]);
  }
  return parsed;
}

// What a parse says, without line numbers and warnings, to compare two reads.
function shapeOf(parsed: ParsedWorkItem): string {
  return JSON.stringify({
    title: parsed.title,
    goal: parsed.goal,
    sections: parsed.sections.map(({ heading, text, fact }) => [heading, text, fact]),
    tasks: parsed.tasks.map(({ id, title, status, note, seen, named }) => [
      id,
      title,
      status,
      note,
      seen,
      named,
    ]),
    decisions: parsed.decisions.map(({ id, choice, reason, supersedes, replaces }) => [
      id,
      choice,
      reason,
      supersedes,
      replaces,
    ]),
  });
}

// Reads a file. `forced` replaces format 1's rules for a marker without
// `format`, so `parseWorkItem` can read such a file both ways.
function parseWith(markdown: string, forced: StructureRules | undefined): ParsedWorkItem {
  if (markdown.length > MAX_MARKDOWN_LENGTH) {
    throw new MarkdownImportError([
      { line: 1, message: `the file is longer than ${MAX_MARKDOWN_LENGTH} characters` },
    ]);
  }
  const lines: Line[] = markdown
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((text, index) => ({ number: index + 1, text, literal: false }));
  const errors: MarkdownIssue[] = [];
  const warnings: MarkdownIssue[] = [];
  let index = 0;
  const skipBlank = () => {
    while (index < lines.length && (lines[index]?.text.trim() ?? "") === "") {
      index++;
    }
  };
  skipBlank();
  let id: string | null = null;
  let status: "open" | "closed" | null = null;
  let named: Seen = null;
  // A file without a work-item marker is hand-written: today's rules.
  let rules: StructureRules = CURRENT_RULES;
  let fileFormat: number | null = null;
  const first = lines[index];
  const marker = first === undefined ? undefined : parseMarker(first.text);
  if (first !== undefined && marker?.kind === "work-item") {
    id = markerId(marker, first.number, errors);
    const value = marker.attributes.status;
    status = value === "open" || value === "closed" ? value : null;
    named = seenOf(marker, "named", first.number, errors);
    const format = marker.attributes.format;
    const legacy = format === undefined || format === String(FORMAT_1);
    fileFormat = legacy ? FORMAT_1 : MARKDOWN_FORMAT;
    if (legacy) {
      // Only a marker without `format` may be a #24 export, so only it is read both ways.
      rules = format === undefined ? (forced ?? FORMAT_1_RULES) : FORMAT_1_RULES;
    } else if (format !== String(MARKDOWN_FORMAT)) {
      throw new MarkdownImportError([
        {
          line: first.number,
          message:
            /^[0-9]+$/.test(format) && Number(format) > MARKDOWN_FORMAT
              ? `the file is markdown format ${format}, newer than this Commons reads (${MARKDOWN_FORMAT})`
              : "the marker's format is not a format this Commons reads",
        },
      ]);
    }
    index++;
    skipBlank();
  }
  const titleLine = lines[index];
  if (titleLine === undefined || !rules.isTitleLine(titleLine.text)) {
    throw new MarkdownImportError([
      { line: titleLine?.number ?? lines.length, message: "the file must start with a # title" },
    ]);
  }
  const title = oneLine(rules.headingText(titleLine.text));
  if (title === "") {
    errors.push({ line: titleLine.number, message: "the title is empty" });
  }
  index++;
  markFences(lines, index, rules);
  const blocks: { heading: Line | null; body: Line[] }[] = [{ heading: null, body: [] }];
  for (; index < lines.length; index++) {
    const line = lines[index] as Line;
    if (!line.literal && rules.isSectionLine(line.text)) {
      blocks.push({ heading: line, body: [] });
    } else {
      (blocks[blocks.length - 1] as { body: Line[] }).body.push(line);
    }
  }
  const [goalBlock, ...sectionBlocks] = blocks;
  const parsed: ParsedWorkItem = {
    id,
    status,
    named,
    format: fileFormat,
    title,
    titleLine: titleLine.number,
    goal: textOf(goalBlock?.body ?? [], warnings, rules),
    sections: [],
    decisions: [],
    tasks: [],
    warnings,
  };
  const sectionsByKey = new Map<string, ParsedSection>();
  // An ID that names two lines would make two changes to one item: only the
  // first line counts.
  const markerIds = new Set<string>();
  const firstTime = (itemId: string | null, line: number, what: string) => {
    if (itemId === null) {
      return true;
    }
    if (markerIds.has(itemId)) {
      warnings.push({ line, message: `left out a ${what} whose ID an earlier line already names` });
      return false;
    }
    markerIds.add(itemId);
    return true;
  };
  for (const { heading, body } of sectionBlocks) {
    const name = oneLine(rules.headingText((heading as Line).text));
    if (isDecisionsHeading(name)) {
      for (const item of listItems(body, warnings)) {
        const decision = decisionOf(item, errors, warnings);
        if (firstTime(decision.id, decision.line, "decision")) {
          parsed.decisions.push(decision);
        }
      }
    } else if (isTasksHeading(name)) {
      for (const item of listItems(body, warnings)) {
        const task = taskOf(item, errors, warnings);
        if (firstTime(task.id, task.line, "task")) {
          parsed.tasks.push(task);
        }
      }
    } else if (name === "") {
      errors.push({ line: (heading as Line).number, message: "a section heading is empty" });
    } else {
      const { fact, rest } = sectionMarker(body, errors);
      const section = {
        line: (heading as Line).number,
        heading: name,
        text: textOf(rest, warnings, rules),
        fact,
      };
      const earlier = sectionsByKey.get(sectionKey(name));
      if (earlier === undefined) {
        sectionsByKey.set(sectionKey(name), section);
        parsed.sections.push(section);
      } else {
        // Two sections with one heading are one section, in file order.
        warnings.push({
          line: section.line,
          message: `the heading "${name}" appears twice; its texts are joined`,
        });
        earlier.text = normalizeText(
          [earlier.text, section.text].filter((t) => t !== "").join("\n\n"),
        );
      }
    }
  }
  if (errors.length > 0) {
    throw new MarkdownImportError(errors);
  }
  return parsed;
}

// Marks the lines of each code fence that closes, from `start` on, as
// literal. Whether a fence closes is known in one backward pass: for each
// line, the longest closing run of each character after it.
function markFences(lines: Line[], start: number, rules: StructureRules): void {
  const longestAfter = {
    "`": new Array<number>(lines.length),
    "~": new Array<number>(lines.length),
  };
  let backticks = 0;
  let tildes = 0;
  for (let i = lines.length - 1; i >= start; i--) {
    longestAfter["`"][i] = backticks;
    longestAfter["~"][i] = tildes;
    const run = rules.closingRun((lines[i] as Line).text);
    if (run?.startsWith("`")) {
      backticks = Math.max(backticks, run.length);
    } else if (run?.startsWith("~")) {
      tildes = Math.max(tildes, run.length);
    }
  }
  let opener: string | null = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] as Line;
    if (opener !== null) {
      line.literal = true;
      if (closesFenceBy(rules, opener, line.text)) {
        opener = null;
      }
      continue;
    }
    const open = rules.fenceOpener(line.text);
    const char = open?.[0] as "`" | "~" | undefined;
    if (open !== null && char !== undefined && (longestAfter[char][i] ?? 0) >= open.length) {
      line.literal = true;
      opener = open;
    }
  }
}

// A text section's marker, if its first non-blank line is one, and the rest.
function sectionMarker(body: Line[], errors: MarkdownIssue[]): { fact: Seen; rest: Line[] } {
  const first = body.findIndex((line) => line.text.trim() !== "");
  const line = body[first];
  const marker = line === undefined || line.literal ? undefined : parseMarker(line.text);
  if (line === undefined || marker?.kind !== "section") {
    return { fact: null, rest: body };
  }
  return { fact: seenOf(marker, "fact", line.number, errors), rest: body.slice(first + 1) };
}

// Free text: every line unescaped, except inside a code fence. A marker line
// out of place is left out.
function textOf(body: Line[], warnings: MarkdownIssue[], rules: StructureRules): string {
  const kept: string[] = [];
  for (const line of body) {
    if (line.literal) {
      kept.push(line.text);
      continue;
    }
    if (line.text.startsWith(MARKER_PREFIX)) {
      warnings.push({ line: line.number, message: "left out a marker outside a list item" });
      continue;
    }
    kept.push(rules.unescapeLine(line.text));
  }
  return normalizeText(kept.join("\n"));
}

type Item = {
  line: number;
  head: string[];
  subs: { line: number; key: string; value: string[] }[];
  marker: Marker | null;
  markerLine: number;
};

const ITEM_START = /^[-*+] |^[-*+]$/;
// A sub-item: two spaces, then a bullet. Export writes `-`; people also write `*` and `+`.
const SUB_ITEM = /^ {2}[-*+] /;

// Splits a list section into items. A line indented by four spaces continues
// the item's text or its last sub-item; a blank line inside an item counts
// only when an indented line follows it.
function listItems(body: Line[], warnings: MarkdownIssue[]): Item[] {
  const items: Item[] = [];
  let item: Item | null = null;
  // The next non-blank line after each line, found in one backward pass, so
  // a section full of blank lines parses in linear time.
  const nextNonBlank = new Array<Line | undefined>(body.length);
  let following: Line | undefined;
  for (let i = body.length - 1; i >= 0; i--) {
    nextNonBlank[i] = following;
    const line = body[i] as Line;
    if (line.text.trim() !== "") {
      following = line;
    }
  }
  for (let i = 0; i < body.length; i++) {
    const line = body[i] as Line;
    const text = line.text;
    if (ITEM_START.test(text)) {
      item = { line: line.number, head: [text.slice(2)], subs: [], marker: null, markerLine: 0 };
      items.push(item);
      continue;
    }
    if (text.trim() === "") {
      const next = nextNonBlank[i];
      if (item !== null && next?.text.startsWith(CONTINUATION_INDENT) === true) {
        continuation(item, text.slice(CONTINUATION_INDENT.length));
      }
      continue;
    }
    if (item === null) {
      warnings.push({ line: line.number, message: "left out text that is not in a list item" });
      continue;
    }
    if (SUB_ITEM.test(text)) {
      const rest = text.slice(SUB_ITEM_PREFIX.length);
      if (/^\[[ xX]\](?: |$)/.test(rest)) {
        warnings.push({
          line: line.number,
          message: `nested tasks are not read; left out "${rest.slice(3).trim()}"`,
        });
        continue;
      }
      const colon = rest.indexOf(":");
      const key = (colon < 0 ? rest : rest.slice(0, colon)).trim().toLowerCase();
      const value = colon < 0 ? "" : rest.slice(colon + 1).replace(/^ /, "");
      item.subs.push({ line: line.number, key, value: [value] });
      continue;
    }
    const marker = text.startsWith(ITEM_MARKER_INDENT) ? parseMarker(text) : undefined;
    if (marker !== undefined) {
      item.marker = marker;
      item.markerLine = line.number;
      continue;
    }
    if (text.startsWith(CONTINUATION_INDENT)) {
      continuation(item, text.slice(CONTINUATION_INDENT.length));
    } else if (text.startsWith("  ")) {
      // A hand-written continuation, indented by two or three spaces.
      continuation(item, text.replace(/^ {2,3}/, ""));
    } else {
      warnings.push({ line: line.number, message: "left out text that is not in a list item" });
    }
  }
  return items;
}

function continuation(item: Item, text: string): void {
  const last = item.subs[item.subs.length - 1];
  (last === undefined ? item.head : last.value).push(text);
}

const TASK_HEAD = /^\[([ xX])\](?: |$)/;

function taskOf(item: Item, errors: MarkdownIssue[], warnings: MarkdownIssue[]): ParsedTask {
  const [first = "", ...rest] = item.head;
  const box = TASK_HEAD.exec(first);
  const title = normalizeText(
    [box === null ? first : first.slice(box[0].length), ...rest].join("\n"),
  );
  if (title === "") {
    errors.push({ line: item.line, message: "a task has no title" });
  }
  let status: TaskStatus = box !== null && box[1] !== " " ? "done" : "todo";
  let note: string | null = null;
  for (const sub of item.subs) {
    const value = normalizeText(sub.value.join("\n"));
    if (sub.key === "blocked" || sub.key === "doing") {
      if (status === "done") {
        warnings.push({
          line: sub.line,
          message: `the task is checked, so "${sub.key}" is left out`,
        });
        continue;
      }
      status = sub.key;
      note = value === "" ? null : value;
    } else if (sub.key === "note") {
      note = value === "" ? null : value;
    } else {
      warnings.push({ line: sub.line, message: `left out an unknown task line "${sub.key}"` });
    }
  }
  return {
    line: item.line,
    id: itemId(item, "task", errors),
    title,
    status,
    note,
    seen:
      item.marker?.kind === "task" ? seenOf(item.marker, "seen", item.markerLine, errors) : null,
    named:
      item.marker?.kind === "task" ? seenOf(item.marker, "named", item.markerLine, errors) : null,
  };
}

// Lines that export writes for people and import does not read.
const DISPLAY_KEYS = new Set(["by", "date", "replaced"]);

function decisionOf(
  item: Item,
  errors: MarkdownIssue[],
  warnings: MarkdownIssue[],
): ParsedDecision {
  const choice = normalizeText(item.head.join("\n"));
  if (choice === "") {
    errors.push({ line: item.line, message: "a decision has no choice" });
  }
  let reason: string | null = null;
  const replaces: string[] = [];
  for (const sub of item.subs) {
    const value = normalizeText(sub.value.join("\n"));
    if (sub.key === "reason") {
      reason = value === "" ? null : value;
    } else if (sub.key === "replaces") {
      if (value !== "") {
        replaces.push(value);
      }
    } else if (!DISPLAY_KEYS.has(sub.key)) {
      warnings.push({ line: sub.line, message: `left out an unknown decision line "${sub.key}"` });
    }
  }
  const supersedes = (item.marker?.attributes.supersedes ?? "")
    .split(",")
    .filter((value) => value !== "");
  for (const value of supersedes) {
    if (!EVENT_ID_PATTERN.test(value)) {
      errors.push({ line: item.markerLine, message: "a supersedes value is not an event ID" });
    }
  }
  return {
    line: item.line,
    id: itemId(item, "decision", errors),
    supersedes,
    choice,
    reason,
    replaces,
  };
}

function itemId(item: Item, kind: "task" | "decision", errors: MarkdownIssue[]): string | null {
  if (item.marker === null) {
    return null;
  }
  if (item.marker.kind !== kind) {
    errors.push({
      line: item.markerLine,
      message: `a ${item.marker.kind} marker in a ${kind} item`,
    });
    return null;
  }
  return markerId(item.marker, item.markerLine, errors);
}

// A marker attribute that holds an event ID, or null if the marker has none.
function seenOf(marker: Marker, attribute: string, line: number, errors: MarkdownIssue[]): Seen {
  const value = marker.attributes[attribute];
  if (value === undefined) {
    return null;
  }
  if (!EVENT_ID_PATTERN.test(value)) {
    errors.push({ line, message: `a marker's ${attribute} is not an event ID` });
    return null;
  }
  return value;
}

function markerId(marker: Marker, line: number, errors: MarkdownIssue[]): string | null {
  const value = marker.attributes.id;
  if (value === undefined) {
    return null;
  }
  if (!EVENT_ID_PATTERN.test(value)) {
    errors.push({ line, message: "a marker's id is not an event ID" });
    return null;
  }
  return value;
}
