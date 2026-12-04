// Reads a work item file into plain data, without looking at any project.
// See format.ts for the shape. Hand-written files may leave out every
// marker; such items are new.

import type { TaskStatus } from "../events.js";
import { EVENT_ID_PATTERN } from "../ids.js";
import { isDecisionsHeading, isTasksHeading } from "./export.js";
import {
  CONTINUATION_INDENT,
  ITEM_MARKER_INDENT,
  isSectionLine,
  isTitleLine,
  MARKER_PREFIX,
  MAX_MARKDOWN_LENGTH,
  type Marker,
  normalizeText,
  parseMarker,
  SUB_ITEM_PREFIX,
  unescapeLine,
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

/** A task as a file states it. */
export type ParsedTask = {
  line: number;
  id: string | null;
  title: string;
  status: TaskStatus;
  note: string | null;
};

/** A text section as a file states it. */
export type ParsedSection = { line: number; heading: string; text: string };

/** A work item file as plain data. Texts are normalized (see normalizeText). */
export type ParsedWorkItem = {
  id: string | null;
  status: "open" | "closed" | null;
  title: string;
  goal: string;
  sections: ParsedSection[];
  decisions: ParsedDecision[];
  tasks: ParsedTask[];
  /** Lines that were left out, and why. */
  warnings: MarkdownIssue[];
};

type Line = { number: number; text: string };

/**
 * Reads a work item file.
 *
 * @throws MarkdownImportError if the file is too long, has no `# ` title, or
 *   has a marker with a malformed ID
 */
export function parseWorkItem(markdown: string): ParsedWorkItem {
  if (markdown.length > MAX_MARKDOWN_LENGTH) {
    throw new MarkdownImportError([
      { line: 1, message: `the file is longer than ${MAX_MARKDOWN_LENGTH} characters` },
    ]);
  }
  const lines: Line[] = markdown
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((text, index) => ({ number: index + 1, text }));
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
  const first = lines[index];
  const marker = first === undefined ? undefined : parseMarker(first.text);
  if (first !== undefined && marker?.kind === "work-item") {
    id = markerId(marker, first.number, errors);
    const value = marker.attributes.status;
    status = value === "open" || value === "closed" ? value : null;
    index++;
    skipBlank();
  }
  const titleLine = lines[index];
  if (titleLine === undefined || !isTitleLine(titleLine.text)) {
    throw new MarkdownImportError([
      { line: titleLine?.number ?? lines.length, message: "the file must start with a # title" },
    ]);
  }
  const title = titleLine.text.slice(1).trim();
  if (title === "") {
    errors.push({ line: titleLine.number, message: "the title is empty" });
  }
  index++;
  const blocks: { heading: Line | null; body: Line[] }[] = [{ heading: null, body: [] }];
  for (; index < lines.length; index++) {
    const line = lines[index] as Line;
    if (isSectionLine(line.text)) {
      blocks.push({ heading: line, body: [] });
    } else {
      (blocks[blocks.length - 1] as { body: Line[] }).body.push(line);
    }
  }
  const [goalBlock, ...sectionBlocks] = blocks;
  const parsed: ParsedWorkItem = {
    id,
    status,
    title,
    goal: textOf(goalBlock?.body ?? [], warnings),
    sections: [],
    decisions: [],
    tasks: [],
    warnings,
  };
  for (const { heading, body } of sectionBlocks) {
    const name = (heading as Line).text.slice(2).trim();
    if (isDecisionsHeading(name)) {
      for (const item of listItems(body, warnings)) {
        parsed.decisions.push(decisionOf(item, errors, warnings));
      }
    } else if (isTasksHeading(name)) {
      for (const item of listItems(body, warnings)) {
        parsed.tasks.push(taskOf(item, errors, warnings));
      }
    } else if (name === "") {
      errors.push({ line: (heading as Line).number, message: "a section heading is empty" });
    } else {
      parsed.sections.push({
        line: (heading as Line).number,
        heading: name,
        text: textOf(body, warnings),
      });
    }
  }
  if (errors.length > 0) {
    throw new MarkdownImportError(errors);
  }
  return parsed;
}

// Free text: every line unescaped. A marker line out of place is left out.
function textOf(body: Line[], warnings: MarkdownIssue[]): string {
  const kept: string[] = [];
  for (const line of body) {
    if (line.text.startsWith(MARKER_PREFIX)) {
      warnings.push({ line: line.number, message: "left out a marker outside a list item" });
      continue;
    }
    kept.push(unescapeLine(line.text));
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

const ITEM_START = /^[-*] |^[-*]$/;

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
    if (text.startsWith(SUB_ITEM_PREFIX)) {
      const rest = text.slice(SUB_ITEM_PREFIX.length);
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
