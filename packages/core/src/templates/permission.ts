// Answers an agent's permission request from a template's rules. A rule can
// reject a request or send it to the person; nothing is allowed by a rule.

import type { PermissionRule, Rule, RuleMatch } from "./template.js";

/**
 * The longest text `decidePermission` searches: the title, the paths, and
 * the raw input's JSON together. Longer input is cut, and a cut request
 * fails closed (see `decidePermission`), so padding cannot hide a match.
 */
export const MAX_REQUEST_TEXT_LENGTH = 100_000;

/** The longest single path `decidePermission` tests. A longer path fails closed. */
export const MAX_REQUEST_PATH_LENGTH = 4_096;

/** The most paths of one request that `decidePermission` tests. More paths fail closed. */
export const MAX_REQUEST_PATHS = 100;

/** How long `decidePermission` may spend on one request, in milliseconds, by default. */
export const DEFAULT_PERMISSION_BUDGET_MS = 50;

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
  | {
      answer: "reject";
      rule: Extract<Rule, { kind: "always-reject" }>;
      /**
       * Set when the rule was not checked against the whole request, but
       * applied because the input was cut (`input-cut`) or matching ran out
       * of time (`time-budget`).
       */
      failedClosed?: FailClosedReason;
    }
  | { answer: "ask"; rule: Extract<Rule, { kind: "ask-before" }> | null };

/** Why a request failed closed. */
export type FailClosedReason = "input-cut" | "time-budget";

/** Options for `decidePermission`. */
export type DecideOptions = {
  /** How long matching may take, in milliseconds. DEFAULT_PERMISSION_BUDGET_MS by default. */
  budgetMs?: number;
  /** The clock, in milliseconds, for tests. `performance.now` by default. */
  now?: () => number;
};

// Thrown inside matching when the time budget runs out.
class BudgetExceeded extends Error {}

/**
 * Decides a permission request from `rules`. The first always-reject rule
 * that matches wins, wherever it is in the list, so adding a rule never
 * weakens another. Otherwise the first matching ask-before rule is returned,
 * and otherwise the person answers with no rule. Guide rules never match.
 *
 * It fails closed. A request with no tool kind meets every rule's `tools`.
 * When the input was too long to search whole (more than
 * MAX_REQUEST_TEXT_LENGTH of text, a path longer than MAX_REQUEST_PATH_LENGTH,
 * or more than MAX_REQUEST_PATHS paths), or matching takes longer than the
 * time budget, a rule's `paths` and `text` can no longer be trusted to rule
 * it out. Then every rule whose `tools` fit applies, and an always-reject
 * one rejects, with `failedClosed` saying why.
 */
export function decidePermission(
  rules: readonly Rule[],
  request: PermissionRequest,
  options: DecideOptions = {},
): PermissionDecision {
  const now = options.now ?? (() => globalThis.performance.now());
  const deadline = now() + (options.budgetMs ?? DEFAULT_PERMISSION_BUDGET_MS);
  const subject = subjectOf(request);
  const check = () => {
    if (now() > deadline) {
      throw new BudgetExceeded();
    }
  };
  let ask: Extract<Rule, { kind: "ask-before" }> | null = null;
  let failedClosed: FailClosedReason | undefined = subject.cut ? "input-cut" : undefined;
  for (const rule of rules) {
    if (rule.kind === "guide") {
      continue;
    }
    let matched: boolean;
    if (failedClosed !== undefined) {
      matched = toolFits(rule.match, subject);
    } else {
      try {
        matched = ruleMatches(rule, subject, check);
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) {
          throw error;
        }
        failedClosed = "time-budget";
        matched = toolFits(rule.match, subject);
      }
    }
    if (!matched) {
      continue;
    }
    if (rule.kind === "always-reject") {
      return failedClosed === undefined
        ? { answer: "reject", rule }
        : { answer: "reject", rule, failedClosed };
    }
    ask ??= rule;
  }
  return { answer: "ask", rule: ask };
}

type Subject = { tool: string | null; paths: string[]; haystack: string; cut: boolean };

function subjectOf(request: PermissionRequest): Subject {
  const given = request.paths ?? [];
  let cut = given.length > MAX_REQUEST_PATHS;
  const paths = given.slice(0, MAX_REQUEST_PATHS).map((path) => {
    cut ||= path.length > MAX_REQUEST_PATH_LENGTH;
    return normalizePath(path.slice(0, MAX_REQUEST_PATH_LENGTH));
  });
  const whole = [request.title ?? "", ...paths, safeJson(request.input)].join("\n");
  cut ||= whole.length > MAX_REQUEST_TEXT_LENGTH;
  const haystack = whole.slice(0, MAX_REQUEST_TEXT_LENGTH).toLowerCase();
  return { tool: request.tool ?? null, paths, haystack, cut };
}

// A request with no tool kind fits every rule's tools.
function toolFits(match: RuleMatch, subject: Subject): boolean {
  return (
    match.tools === undefined ||
    subject.tool === null ||
    match.tools.some((tool) => tool === subject.tool)
  );
}

// Every given field of `match` must match; within a field, any one value.
// `check` throws BudgetExceeded once the time budget is spent.
function ruleMatches(rule: PermissionRule, subject: Subject, check: () => void): boolean {
  const match: RuleMatch = rule.match;
  if (!toolFits(match, subject)) {
    return false;
  }
  const globMatches = (globs: readonly string[], path: string) =>
    globs.some((glob) => {
      check();
      return pathMatches(glob, path);
    });
  if (
    match.paths !== undefined &&
    !subject.paths.some(
      (path) => globMatches(match.paths ?? [], path) && !globMatches(match.exceptPaths ?? [], path),
    )
  ) {
    return false;
  }
  if (match.text !== undefined) {
    let haystack = subject.haystack;
    for (const except of match.exceptText ?? []) {
      check();
      // A line break, so the text on either side never joins into a new match.
      haystack = cutWholeTokens(haystack, except.toLowerCase());
    }
    if (
      !match.text.some((text) => {
        check();
        return haystack.includes(text.toLowerCase());
      })
    ) {
      return false;
    }
  }
  return true;
}

// Characters that may stand right before an excepted token: a path's `/`
// counts, so `./.env.example` is the file `.env.example`.
const TOKEN_START = /[\s'"`()[\]{};&|,=<>/]/;
// Characters that may stand right after one. A `.` or `/` does not, so
// `.env.example.local` and `process.env.SECRET` are other tokens.
const TOKEN_END = /[\s'"`()[\]{};&|,=<>]/;

/**
 * Replaces each whole-token occurrence of `token` in `text` with a line
 * break, so the text on either side never joins into a new match. An
 * occurrence that is part of a longer token, such as `.env.example` in
 * `.env.example.local`, stays.
 */
export function cutWholeTokens(text: string, token: string): string {
  if (token === "") {
    return text;
  }
  let out = "";
  let from = 0;
  let at = text.indexOf(token);
  while (at >= 0) {
    const before = at === 0 ? undefined : text[at - 1];
    const after = text[at + token.length];
    if (
      (before === undefined || TOKEN_START.test(before)) &&
      (after === undefined || TOKEN_END.test(after))
    ) {
      out += `${text.slice(from, at)}\n`;
      from = at + token.length;
      at = text.indexOf(token, from);
    } else {
      at = text.indexOf(token, at + 1);
    }
  }
  return out + text.slice(from);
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
