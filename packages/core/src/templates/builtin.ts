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

// Credential files, by path. The globs are broad on purpose: an
// always-reject rule fails closed. Only known false positives are excepted:
// example env files, and test and spec sources.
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
  ".git-credentials",
  "aws_credentials",
  "client_secret*.json",
  "*application_default_credentials*",
  "*credentials*",
  "*secret*",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.docker/config.json",
  "**/.kube/config",
];
const NOT_CREDENTIAL_PATHS = [".env.example", ".env.sample", "*.test.*", "*.spec.*"];

// Stop before touching credentials. Changing a credential file is rejected,
// as the daemon's default does, so the person makes the change themselves.
// Reads are left to the person's usual answer, so "allow always" stays
// available for reads.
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

// Commands that print every environment variable. A rule of its own, with
// no exceptions, so cutting `process.env` out of the next rule's text never
// lets a dump through.
const ENVIRONMENT_DUMPS = {
  id: "environment-dumps",
  kind: "always-reject",
  match: {
    tools: ["execute"],
    text: [
      "printenv",
      "console.log(process.env",
      "console.dir(process.env",
      "console.table(process.env",
      "json.stringify(process.env",
      "node -p process.env",
      "node -p 'process.env",
      'node -p "process.env',
      "node --print process.env",
      "print(os.environ",
      "print(dict(os.environ",
      "dict(os.environ",
      "pprint(os.environ",
      "json.dumps(dict(os.environ",
      "os.environ.copy()",
    ],
  },
  reason: "An agent stops before printing the environment, which holds secrets. A person runs it.",
} as const;

// Commands that read or change credentials. `.env` also appears in
// `process.env` and `.env.example`, so those whole tokens are cut out first:
// `grep -rn process.env src` goes to the person, `cat .env` and
// `cat .env.example.local` are rejected.
const CREDENTIAL_COMMANDS = {
  id: "credential-commands",
  kind: "always-reject",
  match: {
    tools: ["execute"],
    text: [
      ".env",
      ".ssh/",
      ".aws/",
      ".kube/config",
      ".docker/config.json",
      ".git-credentials",
      ".pgpass",
      "id_rsa",
      "id_ed25519",
      ".pem",
      ".npmrc",
      ".netrc",
      "credentials",
      "client_secret",
      "secrets.json",
      "secrets.yaml",
      "secrets.yml",
      "aws configure",
      "npm login",
      "gh auth",
    ],
    exceptText: ["process.env", ".env.example", ".env.sample"],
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
    ENVIRONMENT_DUMPS,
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
