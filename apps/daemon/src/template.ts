// A project's template, from core's built-in templates (@commons/core/work).
// Core decides permission requests (`decidePermission`): a rule rejects or
// asks, never allows, and an always-reject rule wins whatever its order.
// This module picks the template a new project gets, reads the settings of
// projects made before templates moved to core, and finds the command and
// file paths in a request's raw input so a card can show them.

import {
  BUILT_IN_TEMPLATES,
  FEATURE_WORK_TEMPLATE,
  parseTemplate,
  type Rule,
  type Template,
} from "@commons/core/work";

export type { Template } from "@commons/core/work";

/** The template a new project gets: "Feature work", which stops before credentials and deleting data. */
export const DEFAULT_TEMPLATE: Template = FEATURE_WORK_TEMPLATE;

/** The ids of the built-in templates, for `commons connect --template`. */
export const TEMPLATE_IDS: readonly string[] = BUILT_IN_TEMPLATES.map((template) => template.id);

/** The built-in template with this id, or undefined. */
export function builtInTemplate(id: string): Template | undefined {
  return BUILT_IN_TEMPLATES.find((template) => template.id === id);
}

/**
 * A project's template from its settings. Settings written before templates
 * moved to core hold the daemon's own rule shape (rules with a `permission`
 * field); those projects get the default template.
 */
export function templateFromSettings(value: unknown): { template: Template; upgraded: boolean } {
  const legacy =
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { rules?: unknown }).rules) &&
    !("id" in value);
  return legacy
    ? { template: DEFAULT_TEMPLATE, upgraded: true }
    : { template: parseTemplate(value), upgraded: false };
}

/**
 * Whether any rule that can answer a request covers this tool kind. A card
 * for such a tool never offers "allow always": the agent would remember it
 * and stop asking, so a later request a rule would catch would never reach
 * Commons. A request with no kind is covered by every rule, as in core.
 */
export function ruleCoversTool(rules: readonly Rule[], tool: string | null | undefined): boolean {
  return rules.some(
    (rule) =>
      rule.kind !== "guide" &&
      (rule.match.tools === undefined ||
        tool === undefined ||
        tool === null ||
        rule.match.tools.some((kind) => kind === tool)),
  );
}

// The input fields agents use for a command line or a file path.
const COMMAND_FIELDS = ["command", "cmd", "script"] as const;
const PATH_FIELDS = ["file_path", "filePath", "path", "notebook_path", "target", "destination"];
const PATH_LIST_FIELDS = ["paths", "files"];

/** The command line in a request's raw input, if it has one, for the card. */
export function commandOf(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  const commands: string[] = [];
  for (const field of COMMAND_FIELDS) {
    const value = record[field];
    if (typeof value === "string") {
      commands.push(value);
    } else if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
      commands.push(value.join(" "));
    }
  }
  return commands.length === 0 ? undefined : commands.join("\n");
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
