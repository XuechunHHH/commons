// The templates Commons ships. Each is checked by parseTemplate when this
// module loads, so a bad built-in fails every test.

import { DECISIONS_SECTION, parseTemplate, TASKS_SECTION, type Template } from "./template.js";

// Guides every built-in template gives agents: HLD section 7, "Templates".
const GUIDES = [
  {
    id: "decisions",
    kind: "guide",
    text: "A decision records who made it and why: call decide with the choice and the reason.",
  },
  {
    id: "sources",
    kind: "guide",
    text: "A fact needs a source: call remember with the file and commit, URL, or command it came from. Mark a number you did not measure as an estimate.",
  },
] as const;

// Credential files, by path. Example and template files hold no secrets, so
// they stay editable.
const CREDENTIAL_PATHS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  ".npmrc",
  ".netrc",
  ".pgpass",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.docker/config.json",
  "**/.kube/config",
  "credentials",
  "credentials.json",
  "*.credentials",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "*.secret",
  "*.secrets",
];
const NOT_CREDENTIAL_PATHS = [
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  "*.example",
  "*.sample",
  "*.template",
];

// Stop before touching credentials. Changing a credential file is rejected,
// as the daemon's default does, so the person makes the change themselves.
// Reads are left to the person's usual answer, so "allow always" stays
// available for reads. Files match by path, so an edit to code that
// merely reads `process.env` still goes to the person as usual.
const CREDENTIAL_FILES = {
  id: "credential-files",
  kind: "always-reject",
  match: {
    tools: ["edit", "delete", "move"],
    paths: CREDENTIAL_PATHS,
    exceptPaths: NOT_CREDENTIAL_PATHS,
  },
  reason:
    "An agent stops before changing credential files: keys, tokens, passwords, and files such as .env. A person makes that change.",
} as const;

// Commands that read or change credentials. `.env` alone would also match
// `process.env` and `.env.example`, so those are cut out first.
const CREDENTIAL_COMMANDS = {
  id: "credential-commands",
  kind: "always-reject",
  match: {
    tools: ["execute"],
    text: [
      ".env",
      ".ssh/",
      ".aws/",
      "id_rsa",
      "id_ed25519",
      ".pem",
      ".npmrc",
      ".netrc",
      "aws configure",
      "npm login",
      "gh auth",
      "printenv",
    ],
    exceptText: [
      "process.env",
      "import.meta.env",
      "os.environ",
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.dist",
    ],
  },
  reason:
    "An agent stops before running a command that reads or changes credentials. A person runs it.",
} as const;

// Stop and ask before deleting data.
const DELETE_FILES = {
  id: "delete-files",
  kind: "ask-before",
  match: { tools: ["delete"] },
  reason: "An agent asks a person before deleting files.",
} as const;

const DELETE_DATA = {
  id: "delete-data",
  kind: "ask-before",
  match: {
    tools: ["execute", "edit", "other"],
    text: [
      "rm -r",
      "rm -f",
      "rmdir",
      "drop table",
      "drop database",
      "drop schema",
      "truncate",
      "delete from",
      "git clean",
      "git reset --hard",
      "git push --force",
      "git push -f",
    ],
  },
  reason: "An agent asks a person before a command that deletes data.",
} as const;

/** "Simple": tasks and decisions only. */
export const SIMPLE_TEMPLATE: Template = parseTemplate({
  id: "simple",
  name: "Simple",
  version: 1,
  workItemSections: [TASKS_SECTION, DECISIONS_SECTION],
  rules: [...GUIDES],
});

/** "Feature work": requirements, design, and tasks, and stops before credentials and deleting data. */
export const FEATURE_WORK_TEMPLATE: Template = parseTemplate({
  id: "feature-work",
  name: "Feature work",
  version: 1,
  workItemSections: ["Requirements", "Design", TASKS_SECTION],
  rules: [
    {
      id: "work-item-order",
      kind: "guide",
      text: "Every work item states its requirements, then its design, then its tasks.",
    },
    ...GUIDES,
    CREDENTIAL_FILES,
    CREDENTIAL_COMMANDS,
    DELETE_FILES,
    DELETE_DATA,
  ],
});

/** "Research": questions, findings, and decisions. */
export const RESEARCH_TEMPLATE: Template = parseTemplate({
  id: "research",
  name: "Research",
  version: 1,
  workItemSections: ["Questions", "Findings", DECISIONS_SECTION],
  rules: [...GUIDES],
});

/** Every built-in template. */
export const BUILT_IN_TEMPLATES: readonly Template[] = [
  SIMPLE_TEMPLATE,
  FEATURE_WORK_TEMPLATE,
  RESEARCH_TEMPLATE,
];

/**
 * The template a project's TemplateChosen names, from `known` (the built-in
 * templates by default, plus any the caller loaded from files or links), or
 * undefined if none has that ID and version, or the creator chose none.
 */
export function chosenTemplate(
  choice: { template: string; version: number } | null,
  known: readonly Template[] = BUILT_IN_TEMPLATES,
): Template | undefined {
  return choice === null
    ? undefined
    : known.find(
        (template) => template.id === choice.template && template.version === choice.version,
      );
}

/** The body of the TemplateChosen event that makes `template` a project's template. */
export function templateChoice(template: Template): { template: string; version: number } {
  return { template: template.id, version: template.version };
}
