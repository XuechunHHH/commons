// Answers an agent's permission request from a template's rules. A rule can
// reject a request or send it to the person; nothing is allowed by a rule.

import type { PermissionRule, Rule, RuleMatch } from "./template.js";

/** The longest path and haystack `decidePermission` tests; longer input is cut, never skipped. */
export const MAX_REQUEST_TEXT_LENGTH = 100_000;

/** The most paths of one request that `decidePermission` tests. */
export const MAX_REQUEST_PATHS = 100;

/** The parts of a permission request a rule looks at. */
export type PermissionRequest = {
  /** The ACP tool kind, such as `edit` or `execute`. */
  tool?: string | null | undefined;
  /** The tool call's title, such as "Edit .env". */
  title?: string | null | undefined;
  /** File paths the call touches. */
  paths?: readonly string[] | undefined;
  /** The tool call's raw input. Its JSON text is searched. */
  input?: unknown;
};

/**
 * The answer to a request. `reject`: a rule rejected it, and the person is
 * told. `ask`: the person answers; `rule` is the ask-before rule that
 * matched, or null when no rule covers the request.
 */
export type PermissionDecision =
  | { answer: "reject"; rule: Extract<Rule, { kind: "always-reject" }> }
  | { answer: "ask"; rule: Extract<Rule, { kind: "ask-before" }> | null };

/**
 * Decides a permission request from `rules`. The first always-reject rule
 * that matches wins, wherever it is in the list, so adding a rule never
 * weakens another. Otherwise the first matching ask-before rule is returned,
 * and otherwise the person answers with no rule. Guide rules never match.
 */
export function decidePermission(
  rules: readonly Rule[],
  request: PermissionRequest,
): PermissionDecision {
  const subject = subjectOf(request);
  let ask: Extract<Rule, { kind: "ask-before" }> | null = null;
  for (const rule of rules) {
    if (rule.kind === "guide" || !ruleMatches(rule, subject)) {
      continue;
    }
    if (rule.kind === "always-reject") {
      return { answer: "reject", rule };
    }
    ask ??= rule;
  }
  return { answer: "ask", rule: ask };
}

type Subject = { tool: string | null; paths: string[]; haystack: string };

function subjectOf(request: PermissionRequest): Subject {
  const paths = (request.paths ?? [])
    .slice(0, MAX_REQUEST_PATHS)
    .map((path) => normalizePath(path.slice(0, MAX_REQUEST_TEXT_LENGTH)));
  const haystack = [request.title ?? "", ...paths, safeJson(request.input)]
    .join("\n")
    .slice(0, MAX_REQUEST_TEXT_LENGTH)
    .toLowerCase();
  return { tool: request.tool ?? null, paths, haystack };
}

// Every given field of `match` must match; within a field, any one value.
function ruleMatches(rule: PermissionRule, subject: Subject): boolean {
  const match: RuleMatch = rule.match;
  if (match.tools !== undefined && !match.tools.some((tool) => tool === subject.tool)) {
    return false;
  }
  if (
    match.paths !== undefined &&
    !match.paths.some((glob) => subject.paths.some((path) => pathMatches(glob, path)))
  ) {
    return false;
  }
  if (
    match.text !== undefined &&
    !match.text.some((text) => subject.haystack.includes(text.toLowerCase()))
  ) {
    return false;
  }
  return true;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").toLowerCase();
}

/**
 * Whether `path` matches `glob`, case-insensitively. `*` and `?` stay within
 * one path segment, and `**` crosses segments. A glob without `/` matches the
 * last segment, the file name; any other glob may start at any folder.
 */
export function pathMatches(glob: string, path: string): boolean {
  const pattern = normalizePath(glob);
  const target = normalizePath(path);
  if (!pattern.includes("/")) {
    return globMatches(pattern, target.slice(target.lastIndexOf("/") + 1));
  }
  const anchored = pattern.startsWith("/") || pattern.startsWith("**") ? pattern : `**/${pattern}`;
  return globMatches(anchored, target);
}

type Token =
  | { kind: "char"; char: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "globstar-slash" };

function tokenize(glob: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] as string;
    if (char === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        tokens.push({ kind: "globstar-slash" });
        i += 2;
      } else {
        tokens.push({ kind: "globstar" });
        i += 1;
      }
    } else if (char === "*") {
      tokens.push({ kind: "star" });
    } else if (char === "?") {
      tokens.push({ kind: "any" });
    } else {
      tokens.push({ kind: "char", char });
    }
  }
  return tokens;
}

// Matches by tracking the set of path positions reachable after each token,
// one left-to-right sweep per token, so the time is tokens times path length,
// with no backtracking.
function globMatches(glob: string, path: string): boolean {
  let reachable = new Array<boolean>(path.length + 1).fill(false);
  reachable[0] = true;
  for (const token of tokenize(glob)) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    // Whether a wildcard that started at or before this position is still running.
    let running = false;
    let any = false;
    for (let position = 0; position <= path.length; position++) {
      const here = reachable[position] === true;
      const char = path[position];
      switch (token.kind) {
        case "char":
          if (here && char === token.char) {
            next[position + 1] = true;
          }
          break;
        case "any":
          if (here && char !== undefined && char !== "/") {
            next[position + 1] = true;
          }
          break;
        case "star":
          // Any run of characters without `/`.
          running = here || (running && path[position - 1] !== "/");
          next[position] = running;
          break;
        case "globstar":
          running ||= here;
          next[position] = running;
          break;
        case "globstar-slash":
          // Nothing, or anything that ends with `/`.
          running ||= here;
          next[position] = here || (running && path[position - 1] === "/");
          break;
      }
    }
    for (const value of next) {
      any ||= value;
    }
    if (!any) {
      return false;
    }
    reachable = next;
  }
  return reachable[path.length] === true;
}

function safeJson(value: unknown): string {
  if (value === undefined) {
    return "";
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
