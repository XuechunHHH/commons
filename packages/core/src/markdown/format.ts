// The pieces of the markdown format that export and import share: line
// escaping, the hidden markers that carry IDs, and text normalization.
//
// A work item file looks like this:
//
//   <!-- commons:work-item id=<id> status=open -->
//   # Title
//
//   The goal.
//
//   ## Requirements
//
//   Section text.
//
//   ## Tasks
//
//   - [ ] A task
//     - blocked: why
//     <!-- commons:task id=<id> -->
//
//   ## Decisions
//
//   - The choice
//     - by: ana
//     - date: 2026-12-04
//     - reason: why
//     - replaces: an earlier choice
//     <!-- commons:decision id=<id> supersedes=<id>,<id> -->
//
// Only `# ` and `## ` lines at the start of a line, and `<!-- commons:`
// marker lines, give the file its structure. A text line that would look like
// one of them is written with a backslash in front, which import removes.
// Text inside a list item continues on lines indented by four spaces.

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

// A line that gives a file structure: `#` or `##` then a space, a tab, or
// the end of the line, or a marker. With any number of backslashes in front,
// so escaping can be undone exactly. A `\r` before the end counts as the end,
// because import reads Windows line ends as plain ones.
const NEEDS_ESCAPE = /^\\*(?:#{1,2}(?:[ \t]|\r?$)|<!-- commons:)/;
const ESCAPED = /^\\+(?:#{1,2}(?:[ \t]|\r?$)|<!-- commons:)/;

/** Whether a line is a `# ` heading. */
export function isTitleLine(line: string): boolean {
  return /^#(?:[ \t]|$)/.test(line);
}

/** Whether a line is a `## ` heading. */
export function isSectionLine(line: string): boolean {
  return /^##(?:[ \t]|$)/.test(line);
}

/** Escapes one line of free text so it never reads as structure. */
export function escapeLine(line: string): string {
  return NEEDS_ESCAPE.test(line) ? `\\${line}` : line;
}

/** Undoes `escapeLine`. */
export function unescapeLine(line: string): string {
  return ESCAPED.test(line) ? line.slice(1) : line;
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

/** Text on one line, with each run of whitespace as one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The kinds of marker. */
export const MARKER_KINDS = ["work-item", "task", "decision"] as const;

/** A marker kind. */
export type MarkerKind = (typeof MARKER_KINDS)[number];

/** A marker: its kind and its attributes. */
export type Marker = { kind: MarkerKind; attributes: Record<string, string> };

const MARKER_LINE = /^(?: {2})?<!-- commons:([a-z-]+)((?: [a-z]+=[^\s]*)*) -->[ \t]*$/;

/** Writes a marker comment. Attribute values must not contain whitespace. */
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
export function slugOf(title: string, maxLength = 60): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/, "");
}
