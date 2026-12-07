// The pieces of the markdown format that export and import share: line
// escaping, code fences, the hidden markers that carry IDs, and text
// normalization.
//
// A work item file looks like this:
//
//   <!-- commons:work-item id=<id> status=open named=<event> format=2 -->
//   # Title
//
//   The goal.
//
//   ## Requirements
//   <!-- commons:section fact=<id> -->
//
//   Section text.
//
//   ## Tasks
//
//   - [ ] A task
//     - blocked: why
//     <!-- commons:task id=<id> seen=<event> named=<event> -->
//
//   ## Decisions
//
//   - The choice
//     - by: Ana
//     - date: 2026-12-04
//     - reason: why
//     - replaces: an earlier choice
//     <!-- commons:decision id=<id> supersedes=<id>,<id> -->
//
// In format 2, `# ` and `## ` lines indented by at most three spaces, code
// fence lines, and `<!-- commons:` marker lines give the file its
// structure; a file without `format` was written by format 1, which read
// only column-0 structure (see MARKDOWN_FORMAT). A text line that would look
// like structure is written with a backslash after its indent, which import
// removes. Inside a code fence that closes, lines are kept exactly as they
// are, so code never shows a backslash. Text inside a list item continues on
// lines indented by four spaces.
//
// The markers carry what the file last saw: `named` is the event that set
// the title, `seen` the one that set a task's status, and `fact` a section's
// latest fact. Import changes an item only when the project still has what
// the file saw, so an older file never undoes newer work.

import { isWellFormedString } from "../canonical.js";
import { DECISIONS_SECTION, TASKS_SECTION } from "../templates/template.js";
import { sectionKey } from "../workitems/view.js";

/** The marker that starts every hidden ID comment. */
export const MARKER_PREFIX = "<!-- commons:";

/** How a list item's text continues on its next lines. */
export const CONTINUATION_INDENT = "    ";

/** How a sub-item of a list item starts: `  - key: value`. */
export const SUB_ITEM_PREFIX = "  - ";

/** How a marker line inside a list item starts. */
export const ITEM_MARKER_INDENT = "  ";

/** The longest markdown file `importWorkItem` reads, in UTF-16 code units. */
export const MAX_MARKDOWN_LENGTH = 1_000_000;

/** How many hex digits of a work item's ID its file name ends with. */
export const FILE_ID_LENGTH = 8;

/** The longest slug in a file name. */
export const MAX_SLUG_LENGTH = 60;

// A line that gives a file structure: up to three spaces, as CommonMark
// (and so GitHub) allows, then `#` or `##` and a space, a tab, or the end of
// the line, a code fence, or a marker. With any number of backslashes after
// the indent, so escaping can be undone exactly. A `\r` before the end counts
// as the end, because import reads Windows line ends as plain ones.
const NEEDS_ESCAPE = /^( {0,3})(\\*(?:#{1,2}(?:[ \t]|\r?$)|`{3}|~{3}|<!-- commons:))/;
const ESCAPED = /^( {0,3})\\(\\*(?:#{1,2}(?:[ \t]|\r?$)|`{3}|~{3}|<!-- commons:))/;

// A fence: up to three spaces, then three or more backticks whose info
// string has no backtick (CommonMark), or three or more tildes.
const FENCE_OPEN = /^ {0,3}(?:(`{3,})(?!.*`)|(~{3,}))/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const TITLE_LINE = /^ {0,3}#(?:[ \t]|$)/;
const SECTION_LINE = /^ {0,3}##(?:[ \t]|$)/;

/** Whether a line is a `# ` heading, indented by at most three spaces. */
export function isTitleLine(line: string): boolean {
  return TITLE_LINE.test(line);
}

/** Whether a line is a `## ` heading, indented by at most three spaces. */
export function isSectionLine(line: string): boolean {
  return SECTION_LINE.test(line);
}

/** The text of a `# ` or `## ` heading line, without its indent and marks. */
export function headingText(line: string): string {
  return line.replace(/^ {0,3}#{1,2}/, "");
}

/**
 * The markdown format version export writes, as `format=` on the work-item
 * marker. Format 2 reads `#`, `##`, and fences indented by up to three
 * spaces as structure, as CommonMark does. A file whose marker has no
 * `format` was exported as format 1, which read only column-0 structure and
 * escaped only that; import reads it by format 1's rules, so an old export
 * never changes its structure.
 */
export const MARKDOWN_FORMAT = 2;

/** The format of a file whose work-item marker has no `format`, or `format=1`. */
export const FORMAT_1 = 1;

/** How a format reads structure: what is a heading or a fence, and how text was escaped. */
export interface StructureRules {
  isTitleLine(line: string): boolean;
  isSectionLine(line: string): boolean;
  headingText(line: string): string;
  unescapeLine(line: string): string;
  fenceOpener(line: string): string | null;
  closingRun(line: string): string | null;
}

const FORMAT_1_ESCAPED = /^\\+(?:#{1,2}(?:[ \t]|\r?$)|`{3}|~{3}|<!-- commons:)/;
const FORMAT_1_FENCE_OPEN = /^(`{3,}|~{3,})/;
const FORMAT_1_FENCE_CLOSE = /^(`{3,}|~{3,})[ \t]*$/;

/** Format 1's rules: structure only at column 0. */
export const FORMAT_1_RULES: StructureRules = {
  isTitleLine: (line) => /^#(?:[ \t]|$)/.test(line),
  isSectionLine: (line) => /^##(?:[ \t]|$)/.test(line),
  headingText: (line) => line.replace(/^#{1,2}/, ""),
  unescapeLine: (line) => (FORMAT_1_ESCAPED.test(line) ? line.slice(1) : line),
  fenceOpener: (line) => FORMAT_1_FENCE_OPEN.exec(line.replace(/\r$/, ""))?.[1] ?? null,
  closingRun: (line) => FORMAT_1_FENCE_CLOSE.exec(line.replace(/\r$/, ""))?.[1] ?? null,
};

/** The rules of `MARKDOWN_FORMAT`, which export writes. */
export const CURRENT_RULES: StructureRules = {
  isTitleLine,
  isSectionLine,
  headingText,
  unescapeLine,
  fenceOpener,
  closingRun,
};

/** Whether a line closes the fence `opener` opened, under `rules`. */
export function closesFenceBy(rules: StructureRules, opener: string, line: string): boolean {
  const run = rules.closingRun(line);
  return run !== null && run[0] === opener[0] && run.length >= opener.length;
}

/** Whether a heading names the decisions list. */
export function isDecisionsHeading(heading: string): boolean {
  return sectionKey(heading) === sectionKey(DECISIONS_SECTION);
}

/** Whether a heading names the task checklist. */
export function isTasksHeading(heading: string): boolean {
  return sectionKey(heading) === sectionKey(TASKS_SECTION);
}

/** Escapes one line of free text so it never reads as structure: a backslash after its indent. */
export function escapeLine(line: string): string {
  return line.replace(NEEDS_ESCAPE, (_match, indent: string, rest: string) => `${indent}\\${rest}`);
}

/** Undoes `escapeLine`. */
export function unescapeLine(line: string): string {
  return line.replace(ESCAPED, (_match, indent: string, rest: string) => `${indent}${rest}`);
}

/** The fence a line opens, as its run of backticks or tildes, or null. */
export function fenceOpener(line: string): string | null {
  const match = FENCE_OPEN.exec(line.replace(/\r$/, ""));
  return match === null ? null : (match[1] ?? match[2] ?? null);
}

/** The run of backticks or tildes a line could close a fence with, or null. */
export function closingRun(line: string): string | null {
  return FENCE_CLOSE.exec(line.replace(/\r$/, ""))?.[1] ?? null;
}

/** Whether a line closes the fence `opener` opened: the same character, at least as many. */
export function closesFence(opener: string, line: string): boolean {
  const run = closingRun(line);
  return run !== null && run[0] === opener[0] && run.length >= opener.length;
}

/**
 * Writes a block of free text, such as a section or the goal. A code fence
 * that closes within the block is written as it is; every other line is
 * escaped, an unclosed fence line included, so it cannot swallow the
 * headings after it.
 */
export function blockLines(text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const opener = fenceOpener(line);
    if (opener !== null) {
      let end = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (closesFence(opener, lines[j] as string)) {
          end = j;
          break;
        }
      }
      if (end >= 0) {
        out.push(...lines.slice(i, end + 1));
        i = end;
        continue;
      }
    }
    out.push(escapeLine(line));
  }
  return out;
}

/**
 * Text as it is compared and stored: Windows line ends become `\n`, and
 * blank lines at the start and whitespace at the end are dropped. Two texts
 * that normalize the same are the same text.
 */
export function normalizeText(text: string): string {
  return text
    .replaceAll("\r\n", "\n")
    .replace(/^(?:[ \t\r]*\n)+/, "")
    .trimEnd();
}

/** The kinds of marker. */
export const MARKER_KINDS = ["work-item", "section", "task", "decision"] as const;

/** A marker kind. */
export type MarkerKind = (typeof MARKER_KINDS)[number];

/** A marker: its kind and its attributes. */
export type Marker = { kind: MarkerKind; attributes: Record<string, string> };

const MARKER_LINE = /^(?: {2})?<!-- commons:([a-z-]+)((?: [a-z]+=[^\s]*)*) -->[ \t]*$/;

/** Writes a marker comment. Attribute values must not contain whitespace; empty ones are left out. */
export function formatMarker(kind: MarkerKind, attributes: Record<string, string>): string {
  const parts = Object.entries(attributes)
    .filter(([, value]) => value !== "")
    .map(([name, value]) => ` ${name}=${value}`);
  return `${MARKER_PREFIX}${kind}${parts.join("")} -->`;
}

/** Reads a marker line, indented or not. Undefined if the line is not one. */
export function parseMarker(line: string): Marker | undefined {
  const match = MARKER_LINE.exec(line);
  if (match === null) {
    return undefined;
  }
  const kind = match[1] as string;
  if (!(MARKER_KINDS as readonly string[]).includes(kind)) {
    return undefined;
  }
  const attributes: Record<string, string> = {};
  for (const part of (match[2] ?? "").trim().split(" ")) {
    const equals = part.indexOf("=");
    if (equals > 0) {
      attributes[part.slice(0, equals)] = part.slice(equals + 1);
    }
  }
  return { kind: kind as MarkerKind, attributes };
}

/** Writes text as the first line after `head`, then continuation lines. */
export function itemLines(head: string, text: string): string[] {
  const [first = "", ...rest] = text.split("\n");
  return [`${head}${first}`, ...rest.map((line) => `${CONTINUATION_INDENT}${line}`)];
}

/** A filename-safe slug of a title: lowercase letters and digits, joined by `-`. */
export function slugOf(title: string, maxLength = MAX_SLUG_LENGTH): string {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/, "");
  // Cutting may split a surrogate pair; drop the half that is left.
  return isWellFormedString(slug) ? slug : slug.slice(0, -1).replace(/-+$/, "");
}
