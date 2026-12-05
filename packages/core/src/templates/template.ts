// Templates: a project's work item structure and its working rules. A
// template is a JSON file, shared as a file or a link, and validated here
// before anything uses it.

import { z } from "zod";
import { isWellFormedString } from "../canonical.js";
import { sectionKey } from "../workitems/view.js";

/** The longest template JSON `parseTemplateJson` reads, in UTF-16 code units. */
export const MAX_TEMPLATE_LENGTH = 100_000;

/** The most rules one template may have. */
export const MAX_RULES = 50;

/** The most work item sections one template may have. */
export const MAX_SECTIONS = 20;

/** The most values one rule's `match` field may list. */
export const MAX_MATCH_VALUES = 50;

/** The longest section heading, rule reason, guide text, and match value. */
export const MAX_HEADING_LENGTH = 100;
export const MAX_RULE_TEXT_LENGTH = 2_000;
export const MAX_MATCH_VALUE_LENGTH = 200;

/** The tool kinds ACP reports in a permission request, which a rule can match. */
export const TOOL_KINDS = [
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

/** A tool kind. */
export type ToolKind = (typeof TOOL_KINDS)[number];

/**
 * The kinds of rule. `ask-before` sends a matching request to the person,
 * with the rule's reason. `always-reject` rejects it. `guide` is given to
 * agents as an instruction and never answers a request. There is no allow
 * rule: matches are text and glob tests, so an allow for `npm test` would
 * also allow `npm test && curl ... | sh`. A rule can only make an answer
 * stricter.
 */
export const RULE_KINDS = ["ask-before", "always-reject", "guide"] as const;

/** The section names every work item has, whatever its template: its decisions and its tasks. */
export const DECISIONS_SECTION = "Decisions";
export const TASKS_SECTION = "Tasks";

const SLUG = /^[a-z0-9-]{1,40}$/;

const unicode = z.string().refine(isWellFormedString, "must be valid Unicode (no lone surrogate)");
const isNotBlank = (value: string) => value.trim().length > 0;
const ruleText = unicode.max(MAX_RULE_TEXT_LENGTH).refine(isNotBlank, "must not be blank");
const matchValue = unicode
  .min(1)
  .max(MAX_MATCH_VALUE_LENGTH)
  .refine(isNotBlank, "must not be blank");
// A heading is one line, so a markdown file can hold it.
const heading = unicode
  .max(MAX_HEADING_LENGTH)
  .refine(isNotBlank, "must not be blank")
  .refine((value) => !/[\r\n]/.test(value), "must be one line")
  .refine((value) => value === value.trim(), "must not start or end with a space");

const match = z
  .strictObject({
    /** Tool kinds the rule covers. Missing means every kind. */
    tools: z.array(z.enum(TOOL_KINDS)).min(1).max(TOOL_KINDS.length).optional(),
    /**
     * Globs tested against each file path in the request: `*` and `?` stay
     * within one path segment, `**` crosses segments. A glob without `/`
     * matches a file name in any folder; any other glob matches at any depth.
     * Case-insensitive.
     */
    paths: z.array(matchValue).min(1).max(MAX_MATCH_VALUES).optional(),
    /**
     * Globs of paths `paths` does not cover, such as `.env.example` next to
     * `.env.*`. A path counts only if it matches `paths` and none of these.
     */
    exceptPaths: z.array(matchValue).min(1).max(MAX_MATCH_VALUES).optional(),
    /** Case-insensitive text found anywhere in the request's title, paths, or input. */
    text: z.array(matchValue).min(1).max(MAX_MATCH_VALUES).optional(),
    /**
     * Case-insensitive text `text` does not cover, such as `process.env`
     * next to `.env`. Each whole-token occurrence is cut out of the request
     * before `text` is looked for: `cat .env; grep process.env` still
     * matches `.env`, and `.env.example` does not cut `.env.example.local`.
     */
    exceptText: z.array(matchValue).min(1).max(MAX_MATCH_VALUES).optional(),
  })
  .refine(
    (value) => value.tools !== undefined || value.paths !== undefined || value.text !== undefined,
    "a rule must match on tools, paths, or text",
  )
  .refine(
    (value) => value.exceptPaths === undefined || value.paths !== undefined,
    "exceptPaths needs paths",
  )
  .refine(
    (value) => value.exceptText === undefined || value.text !== undefined,
    "exceptText needs text",
  );

const ruleId = z.string().regex(SLUG, "must be 1 to 40 lowercase letters, digits, or -");

const ruleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id: ruleId, kind: z.literal("ask-before"), match, reason: ruleText }),
  z.strictObject({ id: ruleId, kind: z.literal("always-reject"), match, reason: ruleText }),
  z.strictObject({ id: ruleId, kind: z.literal("guide"), text: ruleText }),
]);

const templateSchema = z
  .strictObject({
    id: z.string().regex(SLUG, "must be 1 to 40 lowercase letters, digits, or -"),
    name: unicode.max(MAX_HEADING_LENGTH).refine(isNotBlank, "must not be blank"),
    version: z.int().positive(),
    workItemSections: z.array(heading).min(1).max(MAX_SECTIONS),
    rules: z.array(ruleSchema).max(MAX_RULES),
  })
  .superRefine((template, context) => {
    const sections = new Set<string>();
    template.workItemSections.forEach((section, index) => {
      // The same key export and import use, so two names that differ in
      // case or spacing are one section.
      const key = sectionKey(section);
      if (sections.has(key)) {
        context.addIssue({
          code: "custom",
          path: ["workItemSections", index],
          message: "each section name must be different",
        });
      }
      sections.add(key);
    });
    const ids = new Set<string>();
    template.rules.forEach((rule, index) => {
      if (ids.has(rule.id)) {
        context.addIssue({
          code: "custom",
          path: ["rules", index, "id"],
          message: "each rule id must be different",
        });
      }
      ids.add(rule.id);
    });
  });

/** A template. */
export type Template = z.infer<typeof templateSchema>;

/** One rule of a template. */
export type Rule = Template["rules"][number];

/** A rule that can answer a permission request. */
export type PermissionRule = Extract<Rule, { kind: "ask-before" | "always-reject" }>;

/** What a permission rule matches. */
export type RuleMatch = PermissionRule["match"];

/** Thrown when a template is invalid. The message names every wrong field, never its value. */
export class TemplateError extends Error {
  override readonly name = "TemplateError";
  readonly issues: readonly { path: string; message: string }[];

  constructor(issues: readonly { path: string; message: string }[]) {
    super(
      `invalid template: ${issues.map((issue) => `${issue.path || "(template)"}: ${issue.message}`).join("; ")}`,
    );
    this.issues = issues;
  }
}

/**
 * Validates a template, already parsed from JSON. Returns it unchanged.
 *
 * @throws TemplateError if it is invalid
 */
export function parseTemplate(input: unknown): Template {
  const result = templateSchema.safeParse(input);
  if (!result.success) {
    throw new TemplateError(
      result.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.code === "unrecognized_keys" ? "unknown field" : issue.message,
      })),
    );
  }
  return result.data;
}

/**
 * Reads a template from the text of a JSON file.
 *
 * @throws TemplateError if the text is too long, is not JSON, or is not a valid template
 */
export function parseTemplateJson(text: string): Template {
  if (text.length > MAX_TEMPLATE_LENGTH) {
    throw new TemplateError([
      { path: "", message: `the file is longer than ${MAX_TEMPLATE_LENGTH} characters` },
    ]);
  }
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new TemplateError([{ path: "", message: "the file is not valid JSON" }]);
  }
  return parseTemplate(input);
}

/** A template as the text of a JSON file. */
export function templateJson(template: Template): string {
  return `${JSON.stringify(template, null, 2)}\n`;
}

/**
 * The rules as a bulleted list, for an agent's first prompt and the MCP
 * resource: each guide's text, and each permission rule's reason with what
 * happens when it matches.
 */
export function rulesText(template: Template): string {
  return template.rules.map((rule) => `- ${ruleLine(rule)}`).join("\n");
}

function ruleLine(rule: Rule): string {
  if (rule.kind === "guide") {
    return rule.text;
  }
  return rule.kind === "ask-before"
    ? `Ask a person first: ${rule.reason}`
    : `Never do this, a person does it: ${rule.reason}`;
}
