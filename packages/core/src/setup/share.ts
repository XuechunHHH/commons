// Shared setup (LLD-13): what a person shares with the project, checked and
// scrubbed before it is written. Skills are markdown instructions; MCP
// servers are a command or an https URL, with the names of the environment
// variables they need, never their values. The daemon and the web app build
// their SkillShared and McpServerShared bodies here, so both refuse the same
// configs.

import {
  CONTROL_CHARACTER,
  ENV_NAME_PATTERN,
  type EventBody,
  MAX_MCP_ARGS,
  MAX_MCP_ENV,
  MAX_NAME_LENGTH,
  MAX_SETUP_DESCRIPTION_LENGTH,
  MAX_SKILL_BYTES,
  MAX_TEXT_LENGTH,
  SETUP_NAME_PATTERN,
} from "../events.js";
import type { FactView, McpTransport } from "../projector.js";
import { findSecret, scrubSecrets } from "../tools/secrets.js";

/** The name of Commons' own MCP server. A shared server may not take it. */
export const COMMONS_MCP_SERVER_NAME = "commons";

/** The MCP prompt name of a shared skill: `skill:<name>`. */
export const SKILL_PROMPT_PREFIX = "skill:";

/** The MCP resource URI of a shared skill: `commons://skills/<name>`. */
export const SKILL_RESOURCE_PREFIX = "commons://skills/";

/** The note every place that shares or shows skills gives the person. */
export const SKILL_TRUST_NOTE =
  "Skills are instructions your agents follow. Share only skills you trust.";

/**
 * The `about` entity of a skill an agent proposed with `propose_skill`:
 * `proposed-skill:<name>`. The proposal is a private fact on the agent's
 * device, until a person there shares it.
 */
export const PROPOSED_SKILL_ENTITY_PREFIX = "proposed-skill:";

/** The source a proposed skill's fact records. */
export const PROPOSED_SKILL_SOURCE = { kind: "other", ref: "propose_skill" } as const;

/** Thrown for setup that cannot be shared. The message says why, never the secret itself. */
export class SetupError extends Error {
  override readonly name = "SetupError";
}

/** A skill as a SKILL.md file holds it: front matter with a name and a description, then markdown. */
export type SkillFile = { name: string; description: string; body: string };

const utf8 = new TextEncoder();

// The front matter: a first line of "---", "key: value" lines, and a line of "---".
const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Reads a SKILL.md-style file: the front matter's `name` and `description`,
 * then the body after it. Throws SetupError when either is missing or wrong.
 */
export function parseSkillFile(text: string): SkillFile {
  const match = FRONT_MATTER.exec(text);
  if (match === null) {
    throw new SetupError(
      'A skill file starts with front matter: a line "---", then "name: <name>" and "description: <one line>", then "---".',
    );
  }
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line);
    if (field !== null) {
      fields.set((field[1] as string).toLowerCase(), unquote((field[2] as string).trim()));
    }
  }
  const skill = {
    name: fields.get("name") ?? "",
    description: fields.get("description") ?? "",
    body: text.slice(match[0].length).replace(/^\s*\n/, ""),
  };
  checkSkill(skill);
  return skill;
}

function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value);
  return quoted === null ? value : (quoted[2] as string);
}

/** A skill as SKILL.md text: its front matter, then its body. */
export function skillFileText(skill: SkillFile): string {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}`;
}

function checkName(name: string, what: string): void {
  if (!SETUP_NAME_PATTERN.test(name)) {
    throw new SetupError(
      `A ${what} name is 1 to 63 lowercase letters, digits, and "-", starting with a letter or digit, such as "release-notes".`,
    );
  }
}

function checkDescription(description: string, what: string): void {
  if (description.trim() === "" || description.length > MAX_SETUP_DESCRIPTION_LENGTH) {
    throw new SetupError(
      `A ${what} needs a description of one line, at most ${MAX_SETUP_DESCRIPTION_LENGTH} characters.`,
    );
  }
  if (CONTROL_CHARACTER.test(description)) {
    throw new SetupError(`A ${what} description is one line, with no control characters.`);
  }
  refuseSecret(description, "The description");
}

function checkSkill(skill: SkillFile): void {
  checkName(skill.name, "skill");
  checkDescription(skill.description, "skill");
  if (skill.body.trim() === "") {
    throw new SetupError("The skill has no instructions after its front matter.");
  }
  if (utf8.encode(skill.body).length > MAX_SKILL_BYTES) {
    throw new SetupError(`A skill is at most ${MAX_SKILL_BYTES / 1024} KB.`);
  }
}

function refuseSecret(text: string, where: string): void {
  const found = findSecret(text);
  if (found !== undefined) {
    throw new SetupError(
      `${where} looks like it holds ${found}. Commons never shares secrets: remove it.`,
    );
  }
}

/**
 * The SkillShared body for a skill, with every secret in its body replaced
 * (`scrubSecrets`), and how many were. A secret in the description is
 * refused instead, because a description is one line a person reads.
 */
export function skillSharedBody(skill: SkillFile & { replaces?: string }): {
  body: EventBody<"SkillShared">;
  removed: number;
} {
  checkSkill(skill);
  const scrubbed = scrubSecrets(skill.body);
  return {
    body: {
      name: skill.name,
      description: skill.description,
      body: scrubbed.text,
      ...(skill.replaces === undefined ? {} : { replaces: skill.replaces }),
    },
    removed: scrubbed.removed,
  };
}

// An argument or query parameter whose name says it holds a credential.
const CREDENTIAL_NAME = /(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|credential)/i;

/** One MCP server to share, as a person describes it. */
export type McpServerInput = {
  name: string;
  description: string;
  transport: McpTransport;
  env: readonly string[];
  replaces?: string;
};

/**
 * The McpServerShared body for a server config, or SetupError naming what
 * looked like a secret: an argument, the URL, or the description that
 * `findSecret` matches, or a credential passed as `--token=...`,
 * `--api-key <value>`, or a query parameter such as `?token=`. Credentials
 * go in environment variables, which the config names but never holds.
 */
export function mcpServerSharedBody(input: McpServerInput): EventBody<"McpServerShared"> {
  checkName(input.name, "server");
  if (input.name === COMMONS_MCP_SERVER_NAME) {
    throw new SetupError(
      `"${COMMONS_MCP_SERVER_NAME}" is Commons' own MCP server. Pick another name.`,
    );
  }
  checkDescription(input.description, "server");
  const env = [...new Set(input.env)];
  if (env.length > MAX_MCP_ENV) {
    throw new SetupError(`A server may name at most ${MAX_MCP_ENV} environment variables.`);
  }
  const wrongEnv = env.find((name) => !ENV_NAME_PATTERN.test(name));
  if (wrongEnv !== undefined) {
    throw new SetupError(
      "An environment variable name is capital letters, digits, and _, starting with a letter, such as LINEAR_API_KEY. Pass the name only, never its value.",
    );
  }
  const { transport } = input;
  if (transport.type === "stdio") {
    checkStdio(transport.command, transport.args);
  } else {
    checkUrl(transport.url);
  }
  return {
    name: input.name,
    description: input.description,
    transport:
      transport.type === "stdio"
        ? { type: "stdio", command: transport.command, args: [...transport.args] }
        : { type: "http", url: transport.url },
    env,
    ...(input.replaces === undefined ? {} : { replaces: input.replaces }),
  };
}

function checkStdio(command: string, args: readonly string[]): void {
  if (command.trim() === "" || command.length > MAX_NAME_LENGTH) {
    throw new SetupError(`The command must be 1 to ${MAX_NAME_LENGTH} characters.`);
  }
  if (args.length > MAX_MCP_ARGS) {
    throw new SetupError(`A server may have at most ${MAX_MCP_ARGS} arguments.`);
  }
  if (CONTROL_CHARACTER.test(command)) {
    throw new SetupError("The command has a control character, such as a line break.");
  }
  refuseSecret(command, "The command");
  args.forEach((arg, index) => {
    const where = `Argument ${index + 1}`;
    if (arg.trim() === "" || arg.length > MAX_NAME_LENGTH) {
      throw new SetupError(`${where} must be 1 to ${MAX_NAME_LENGTH} characters.`);
    }
    if (CONTROL_CHARACTER.test(arg)) {
      throw new SetupError(`${where} has a control character, such as a line break.`);
    }
    refuseSecret(arg, where);
    const option = /^--?([\w.-]+)(=(.*))?$/.exec(arg);
    const next = args[index + 1];
    if (
      option !== null &&
      CREDENTIAL_NAME.test(option[1] as string) &&
      (option[3] !== undefined ? option[3] !== "" : next !== undefined && !next.startsWith("-"))
    ) {
      throw new SetupError(
        `${where} passes a credential on the command line. Name its environment variable with --env instead.`,
      );
    }
  });
}

function checkUrl(url: string): void {
  refuseSecret(url, "The URL");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SetupError("The URL is not a URL. Use https://...");
  }
  if (parsed.protocol !== "https:") {
    throw new SetupError("A shared MCP server URL must use https.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SetupError("The URL names a user or a password. Remove it.");
  }
  for (const key of parsed.searchParams.keys()) {
    if (CREDENTIAL_NAME.test(key)) {
      throw new SetupError("The URL passes a credential in its query. Remove it.");
    }
  }
}

/** One line for a server's transport, as a person reads it before approving. */
export function describeTransport(transport: McpTransport): string {
  return transport.type === "stdio"
    ? [transport.command, ...transport.args].map(shellWord).join(" ")
    : transport.url;
}

// A word as a shell would need it written, so the line shows exactly what runs.
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;
}

/**
 * The FactAdded body of a skill an agent proposes (`propose_skill`): a
 * private fact holding the skill as SKILL.md text, about
 * `proposed-skill:<name>`. Private facts never leave the device, so nothing
 * reaches teammates until a person shares it (`commons share skill <id>`).
 * Secrets are refused, as in every agent write.
 */
export function proposedSkillFact(skill: SkillFile): EventBody<"FactAdded"> {
  checkSkill(skill);
  refuseSecret(skill.body, "The skill");
  const text = skillFileText(skill);
  if (text.length > MAX_TEXT_LENGTH) {
    throw new SetupError(
      `A proposed skill is at most ${MAX_TEXT_LENGTH} characters with its front matter. Write a longer skill to a SKILL.md file, and ask the person to share it with commons share skill <path>.`,
    );
  }
  return {
    text,
    sources: [{ ...PROPOSED_SKILL_SOURCE }],
    about: [`${PROPOSED_SKILL_ENTITY_PREFIX}${skill.name}`],
    scope: "private",
  };
}

/** The skill a proposed skill's fact holds, or null when the fact is not one. */
export function readProposedSkill(fact: FactView): SkillFile | null {
  if (
    fact.scope !== "private" ||
    !fact.about.some((name) => name.startsWith(PROPOSED_SKILL_ENTITY_PREFIX))
  ) {
    return null;
  }
  try {
    return parseSkillFile(fact.text);
  } catch {
    return null;
  }
}
