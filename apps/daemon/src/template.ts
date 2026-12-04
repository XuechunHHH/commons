// A project's template rules. Every rule has text that the launcher gives to
// agents. A rule can also answer permission requests: when an agent asks
// before acting and the request matches, the rule answers instead of the
// person. Templates are a placeholder until LLD-08 defines how they are
// shared; for now a project keeps its template in its local settings.

import { z } from "zod";

/** The tool kinds ACP reports, which a rule can match. */
export const RULE_TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
] as const;

/**
 * What a rule does with a permission request it matches. There is no
 * "allow": patterns are substring tests, so an allow rule for `npm test`
 * would also approve `npm test && curl ... | sh`. A rule can only make the
 * answer stricter; anything a rule does not reject goes to the person.
 */
export const RULE_ANSWERS = ["reject", "ask"] as const;

/** How much of a field one pattern test sees. Longer fields are tested in overlapping windows. */
export const MAX_RULE_FIELD_CHARS = 4_096;

/** How far the windows of a long field overlap, so a match across a window edge is still found. */
export const RULE_WINDOW_OVERLAP_CHARS = 512;

/**
 * The longest field rules test. A longer field, such as a huge command line,
 * counts as matching every rule, so padding a command can never slip it past
 * a reject rule.
 */
export const MAX_RULE_INPUT_CHARS = 65_536;

/**
 * Patterns that could take exponential time (nested quantifiers such as
 * `(a+)+`) or that need backtracking state (backreferences). A pattern runs
 * on text the agent controls, so these are refused when settings load.
 */
const UNSAFE_PATTERN_SHAPES = [/\((?:[^()\\]|\\.)*[+*}?]\)\s*[+*{]/, /\\[1-9]/, /\\k</];

/** Why a rule pattern cannot be used, or undefined if it can. */
export function patternProblem(pattern: string): string | undefined {
  try {
    new RegExp(pattern, "i");
  } catch (error) {
    return `is not a valid regular expression (${(error as Error).message})`;
  }
  if (UNSAFE_PATTERN_SHAPES.some((shape) => shape.test(pattern))) {
    return "has a nested quantifier or a backreference, which could hang Commons on long input";
  }
  return undefined;
}

const patternSchema = z
  .string()
  .min(1)
  .max(200)
  .superRefine((pattern, context) => {
    const problem = patternProblem(pattern);
    if (problem !== undefined) {
      context.addIssue({
        code: "custom",
        message: `the pattern ${JSON.stringify(pattern)} ${problem}`,
      });
    }
  });

const ruleSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/, "must be 1 to 40 lowercase letters, digits, or -"),
  text: z.string().min(1).max(500),
  permission: z
    .strictObject({
      /**
       * Tool kinds the rule covers. Empty or missing means every kind. A
       * request whose kind is missing or "other" is covered by every rule,
       * so an adapter that leaves the kind out cannot slip past a rule.
       */
      kinds: z.array(z.enum(RULE_TOOL_KINDS)).optional(),
      /**
       * Case-insensitive regular expressions. Each is tested on its own
       * against the request's title, its command, and each file path, never
       * against file contents.
       */
      matches: z.array(patternSchema).min(1),
      answer: z.enum(RULE_ANSWERS),
    })
    .optional(),
});

/** The zod schema of a template. */
export const templateSchema = z.strictObject({
  name: z.string().min(1).max(100),
  rules: z.array(ruleSchema).max(50),
});

export type TemplateRule = z.infer<typeof ruleSchema>;
export type Template = z.infer<typeof templateSchema>;

// Text before and after a word, so `token` matches GITHUB_TOKEN and
// access_token.txt but not tokenizer.ts, and `secret` does not match secretary.
const WORD_START = "(^|[^a-z])";
const WORD_END = "([^a-z]|$)";

/** The template a new project gets. The rules follow HLD section 7, "Templates". */
export const DEFAULT_TEMPLATE: Template = {
  name: "General",
  rules: [
    {
      id: "credentials",
      text: "Agents may not edit, move, or delete credentials, or run commands that touch them: keys, tokens, passwords, and files such as .env. Commons rejects these requests; a person makes such changes.",
      permission: {
        kinds: ["edit", "delete", "move", "execute"],
        matches: [
          "(^|[^a-z0-9])\\.env(\\.[a-z0-9._-]+)?([^a-z0-9._-]|$)",
          `${WORD_START}credentials?${WORD_END}`,
          `${WORD_START}secrets?${WORD_END}`,
          `${WORD_START}passw(or)?ds?${WORD_END}`,
          "api[_-]?keys?",
          `${WORD_START}tokens?${WORD_END}`,
          "github_pat_|gh[pousr]_[a-z0-9]",
          "id_(rsa|ed25519|ecdsa|dsa)",
          "(^|[/\\\\])\\.(ssh|aws|gnupg|kube|docker)([/\\\\]|$)",
          "\\.(npmrc|netrc|pypirc|pgpass)",
          "\\.(pem|key|p12|pfx|keystore)$",
        ],
        answer: "reject",
      },
    },
    {
      id: "decisions",
      text: "A decision records who made it and why: call decide with the choice and the reason.",
    },
    {
      id: "sources",
      text: "A fact needs a source: call remember with the file and commit, URL, or command it came from.",
    },
  ],
};

/** The parts of a permission request a rule looks at. */
export type PermissionSubject = {
  kind?: string | null | undefined;
  title?: string | null | undefined;
  paths?: readonly string[] | undefined;
  input?: unknown;
};

/** The rule that covers a permission request, and what it answers. */
export type RuleMatch = { rule: TemplateRule; answer: (typeof RULE_ANSWERS)[number] };

// The input fields agents use for a command line or a file path.
const COMMAND_FIELDS = ["command", "cmd", "script"] as const;
const PATH_FIELDS = ["file_path", "filePath", "path", "notebook_path", "target", "destination"];
const PATH_LIST_FIELDS = ["paths", "files"];

/** The command line in a request's raw input, if it has one. */
export function commandOf(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  for (const field of COMMAND_FIELDS) {
    const value = record[field];
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
      return value.join(" ");
    }
  }
  return undefined;
}

/** The file paths in a request's raw input. */
export function pathsOf(input: unknown): string[] {
  if (input === null || typeof input !== "object") {
    return [];
  }
  const record = input as Record<string, unknown>;
  const paths: string[] = [];
  for (const field of PATH_FIELDS) {
    const value = record[field];
    if (typeof value === "string") {
      paths.push(value);
    }
  }
  for (const field of PATH_LIST_FIELDS) {
    const value = record[field];
    if (Array.isArray(value)) {
      paths.push(...value.filter((item): item is string => typeof item === "string"));
    }
  }
  return paths;
}

// Each pattern is compiled once.
const compiled = new Map<string, RegExp>();

function regex(pattern: string): RegExp {
  let value = compiled.get(pattern);
  if (value === undefined) {
    value = new RegExp(pattern, "i");
    compiled.set(pattern, value);
  }
  return value;
}

/**
 * The rule that covers a request, or undefined. Each pattern is tested
 * against the title, the command, and each file path separately. A long
 * field is tested in overlapping windows of MAX_RULE_FIELD_CHARS, so every
 * part of it is seen, and one longer than MAX_RULE_INPUT_CHARS matches every
 * rule. A reject rule wins over an ask rule whatever their
 * order, so adding a rule never weakens another.
 */
export function matchPermissionRule(
  rules: readonly TemplateRule[],
  subject: PermissionSubject,
): RuleMatch | undefined {
  const command = commandOf(subject.input);
  const fields = [
    subject.title ?? "",
    ...(command === undefined ? [] : [command]),
    ...(subject.paths ?? []),
    ...pathsOf(subject.input),
  ].filter((field) => field !== "");
  const tooLong = fields.some((field) => field.length > MAX_RULE_INPUT_CHARS);
  const windows = fields.flatMap(fieldWindows);
  const unknownKind =
    subject.kind === undefined || subject.kind === null || subject.kind === "other";
  let ask: RuleMatch | undefined;
  for (const rule of rules) {
    const permission = rule.permission;
    if (permission === undefined) {
      continue;
    }
    const kinds = permission.kinds ?? [];
    if (!unknownKind && kinds.length > 0 && !kinds.some((kind) => kind === subject.kind)) {
      continue;
    }
    const matched =
      tooLong ||
      permission.matches.some((pattern) => windows.some((window) => regex(pattern).test(window)));
    if (matched) {
      if (permission.answer === "reject") {
        return { rule, answer: "reject" };
      }
      ask ??= { rule, answer: "ask" };
    }
  }
  return ask;
}

// A field in windows of MAX_RULE_FIELD_CHARS that overlap, covering all of it.
function fieldWindows(field: string): string[] {
  if (field.length <= MAX_RULE_FIELD_CHARS) {
    return [field];
  }
  const windows: string[] = [];
  const step = MAX_RULE_FIELD_CHARS - RULE_WINDOW_OVERLAP_CHARS;
  for (let start = 0; start < field.length; start += step) {
    windows.push(field.slice(start, start + MAX_RULE_FIELD_CHARS));
    if (start + MAX_RULE_FIELD_CHARS >= field.length) {
      break;
    }
  }
  return windows;
}

/** The rules as a bulleted list, for an agent's first prompt or an MCP resource. */
export function rulesText(template: Template): string {
  return template.rules.map((rule) => `- ${rule.text}`).join("\n");
}
