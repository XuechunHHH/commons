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

const ruleSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/, "must be 1 to 40 lowercase letters, digits, or -"),
  text: z.string().min(1).max(500),
  permission: z
    .strictObject({
      /** Tool kinds the rule covers. Empty or missing means every kind. */
      kinds: z.array(z.enum(RULE_TOOL_KINDS)).optional(),
      /** Case-insensitive regular expressions, tested against the request's title, paths, and input. */
      matches: z.array(z.string().min(1).max(200)).min(1),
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

/** The template a new project gets. The rules follow HLD section 7, "Templates". */
export const DEFAULT_TEMPLATE: Template = {
  name: "General",
  rules: [
    {
      id: "credentials",
      text: "An agent stops and asks a person before touching credentials: keys, tokens, passwords, and files such as .env.",
      permission: {
        kinds: ["edit", "delete", "move", "execute"],
        matches: [
          "\\.env\\b",
          "credential",
          "secret",
          "password",
          "api[_-]?key",
          "\\btoken\\b",
          "id_rsa",
          "id_ed25519",
          "\\.ssh/",
          "\\.aws/",
          "\\.npmrc",
          "\\.pem\\b",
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

/**
 * The rule that covers a request, or undefined. A rule's patterns are tested
 * against the request's title, file paths, and raw input as JSON. A reject
 * rule wins over an ask rule whatever their order, so adding a rule never
 * weakens another.
 */
export function matchPermissionRule(
  rules: readonly TemplateRule[],
  subject: PermissionSubject,
): RuleMatch | undefined {
  const haystack = [subject.title ?? "", ...(subject.paths ?? []), safeJson(subject.input)].join(
    "\n",
  );
  let ask: RuleMatch | undefined;
  for (const rule of rules) {
    const permission = rule.permission;
    if (permission === undefined) {
      continue;
    }
    const kinds = permission.kinds ?? [];
    if (kinds.length > 0 && !kinds.some((kind) => kind === subject.kind)) {
      continue;
    }
    if (permission.matches.some((pattern) => new RegExp(pattern, "i").test(haystack))) {
      if (permission.answer === "reject") {
        return { rule, answer: "reject" };
      }
      ask ??= { rule, answer: "ask" };
    }
  }
  return ask;
}

/** The rules as a bulleted list, for an agent's first prompt or an MCP resource. */
export function rulesText(template: Template): string {
  return template.rules.map((rule) => `- ${rule.text}`).join("\n");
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
