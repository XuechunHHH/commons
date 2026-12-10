// The checks and scrub that every shared skill and MCP server config goes
// through before it is written (LLD-13).

import { describe, expect, it } from "vitest";
import { MAX_TEXT_LENGTH } from "../events.js";
import type { FactView } from "../projector.js";
import { makeEvent } from "../test-support.js";
import { SECRET_PLACEHOLDER } from "../tools/secrets.js";
import {
  describeTransport,
  mcpServerSharedBody,
  parseSkillFile,
  proposedSkillFact,
  readProposedSkill,
  SetupError,
  skillFileText,
  skillSharedBody,
} from "./share.js";

const GITHUB_TOKEN = `ghp_${"a".repeat(36)}`;

const SKILL_MD = `---
name: release-notes
description: "Write release notes from merged PRs"
---

# Release notes

List each merged PR in one line.
`;

describe("parseSkillFile", () => {
  it("reads the front matter's name and description, then the body", () => {
    expect(parseSkillFile(SKILL_MD)).toEqual({
      name: "release-notes",
      description: "Write release notes from merged PRs",
      body: "# Release notes\n\nList each merged PR in one line.\n",
    });
    expect(parseSkillFile(skillFileText(parseSkillFile(SKILL_MD)))).toEqual(
      parseSkillFile(SKILL_MD),
    );
  });

  it("refuses a file without front matter, a bad name, or an empty body", () => {
    expect(() => parseSkillFile("# Notes")).toThrow(SetupError);
    expect(() => parseSkillFile(SKILL_MD.replace("release-notes", "Release Notes"))).toThrow(
      /lowercase/,
    );
    expect(() => parseSkillFile("---\nname: a\ndescription: b\n---\n\n  \n")).toThrow(
      /no instructions/,
    );
  });
});

describe("skillSharedBody", () => {
  it("scrubs secrets from the body and counts them", () => {
    const { body, removed } = skillSharedBody({
      ...parseSkillFile(SKILL_MD),
      body: `Use ${GITHUB_TOKEN} to read.`,
    });
    expect(removed).toBe(1);
    expect(body.body).toBe(`Use ${SECRET_PLACEHOLDER} to read.`);
    expect(() => makeEvent("SkillShared", body)).not.toThrow();
  });

  it("refuses a secret in the description", () => {
    expect(() =>
      skillSharedBody({ ...parseSkillFile(SKILL_MD), description: `token ${GITHUB_TOKEN}` }),
    ).toThrow(/The description looks like it holds a GitHub token/);
  });
});

describe("mcpServerSharedBody", () => {
  const base = {
    name: "linear",
    description: "Linear issues",
    transport: { type: "stdio" as const, command: "npx", args: ["-y", "linear-mcp"] },
    env: ["LINEAR_API_KEY"],
  };

  it("keeps env names only, and builds a valid event body", () => {
    const body = mcpServerSharedBody(base);
    expect(body).toEqual({ ...base, transport: { ...base.transport } });
    expect(() => makeEvent("McpServerShared", body)).not.toThrow();
  });

  it("refuses an argument or URL that looks like a secret, and names where", () => {
    expect(() =>
      mcpServerSharedBody({
        ...base,
        transport: { ...base.transport, args: ["-y", GITHUB_TOKEN] },
      }),
    ).toThrow(/Argument 2 looks like it holds a GitHub token/);
    expect(() =>
      mcpServerSharedBody({
        ...base,
        transport: { ...base.transport, args: ["--api-key=abc123"] },
      }),
    ).toThrow(/Argument 1 passes a credential/);
    expect(() =>
      mcpServerSharedBody({
        ...base,
        transport: { ...base.transport, args: ["--token", "abc123"] },
      }),
    ).toThrow(/Argument 1 passes a credential/);
    expect(() =>
      mcpServerSharedBody({
        ...base,
        transport: { type: "http", url: "https://mcp.example.com/sse?token=abc" },
      }),
    ).toThrow(/credential in its query/);
    expect(() =>
      mcpServerSharedBody({
        ...base,
        transport: { type: "http", url: "https://me:pw@mcp.example.com/" },
      }),
    ).toThrow(SetupError);
  });

  it("refuses a line break in an argument or the description", () => {
    expect(() =>
      mcpServerSharedBody({ ...base, transport: { ...base.transport, args: ["a\n  Runs: x"] } }),
    ).toThrow(/Argument 1 has a control character/);
    expect(() => mcpServerSharedBody({ ...base, description: "a\nb" })).toThrow(/one line/);
  });

  it("refuses an env value, the name commons, and plain http", () => {
    expect(() => mcpServerSharedBody({ ...base, env: ["LINEAR_API_KEY=lin_123"] })).toThrow(
      /name only/,
    );
    expect(() => mcpServerSharedBody({ ...base, name: "commons" })).toThrow(/own MCP server/);
    expect(() =>
      mcpServerSharedBody({ ...base, transport: { type: "http", url: "http://mcp.example.com/" } }),
    ).toThrow(/https/);
  });

  it("shows the command as a shell would need it written", () => {
    expect(describeTransport({ type: "stdio", command: "npx", args: ["-y", "a b", "it's"] })).toBe(
      `npx -y 'a b' 'it'"'"'s'`,
    );
  });
});

describe("proposed skills", () => {
  it("are a private fact a person can read back as a skill", () => {
    const skill = parseSkillFile(SKILL_MD);
    const body = proposedSkillFact(skill);
    expect(body.scope).toBe("private");
    expect(body.about).toEqual(["proposed-skill:release-notes"]);
    const fact = { text: body.text, scope: "private", about: body.about } as FactView;
    expect(readProposedSkill(fact)).toEqual(skill);
    expect(readProposedSkill({ ...fact, scope: "project" })).toBeNull();
  });

  it("refuse secrets and a skill too long for a fact", () => {
    const skill = parseSkillFile(SKILL_MD);
    expect(() => proposedSkillFact({ ...skill, body: GITHUB_TOKEN })).toThrow(/GitHub token/);
    expect(() => proposedSkillFact({ ...skill, body: "a".repeat(MAX_TEXT_LENGTH) })).toThrow(
      /commons share skill <path>/,
    );
  });
});
