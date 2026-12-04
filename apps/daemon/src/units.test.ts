// Unit tests for the small pieces: template rules, plan matching, the
// placeholder identity, invite links, questions, and time arguments.

import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adapterCommand } from "./acp/launch.js";
import { bestTaskMatch, draftHandoff, titleSimilarity } from "./acp/plan.js";
import { type Answerer, QuestionBroker, YES_NO } from "./acp/questions.js";
import { parseInviteLink } from "./commands.js";
import type { CommonsHome } from "./home.js";
import { readJsonFile, writePrivateJson } from "./home.js";
import { IdentityFileError, PlaceholderIdentityStore } from "./identity.js";
import { randomProjectId } from "./project.js";
import { findSecret } from "./secrets.js";
import { DEFAULT_TEMPLATE, matchPermissionRule, templateSchema } from "./template.js";
import { temporaryHome } from "./test-support.js";
import { parseUntil } from "./time.js";

describe("template rules", () => {
  const rules = DEFAULT_TEMPLATE.rules;

  it("reject a change to credentials, by title, path, or input", () => {
    expect(matchPermissionRule(rules, { kind: "edit", title: "Edit .env" })?.answer).toBe("reject");
    expect(
      matchPermissionRule(rules, {
        kind: "edit",
        title: "Edit file",
        paths: ["/home/a/.aws/config"],
      })?.rule.id,
    ).toBe("credentials");
    expect(
      matchPermissionRule(rules, {
        kind: "execute",
        title: "Run",
        input: { command: "cat id_rsa" },
      })?.answer,
    ).toBe("reject");
  });

  it("let a reject rule win over an earlier ask rule, and have no allow answer", () => {
    const ask = {
      id: "tests",
      text: "Ask before tests.",
      permission: { kinds: ["execute" as const], matches: ["npm test"], answer: "ask" as const },
    };
    const command = { kind: "execute", title: "npm test; cat ~/.aws/credentials" };
    expect(matchPermissionRule([ask, ...rules], command)).toMatchObject({
      answer: "reject",
      rule: { id: "credentials" },
    });
    expect(
      matchPermissionRule([ask, ...rules], { kind: "execute", title: "npm test" }),
    ).toMatchObject({ answer: "ask", rule: { id: "tests" } });
    expect(
      templateSchema.safeParse({
        name: "t",
        rules: [{ ...ask, permission: { ...ask.permission, answer: "allow" } }],
      }).success,
    ).toBe(false);
  });

  it("leave other requests and reads to the person", () => {
    expect(
      matchPermissionRule(rules, { kind: "edit", title: "Edit src/parser.ts" }),
    ).toBeUndefined();
    expect(matchPermissionRule(rules, { kind: "read", title: "Read .env" })).toBeUndefined();
  });
});

describe("plan steps and tasks", () => {
  it("match by title words", () => {
    expect(titleSimilarity("Speed up the parser", "Parser speed")).toBe(1);
    expect(titleSimilarity("Write docs", "Parser speed")).toBe(0);
    const tasks = [{ title: "Parser speed" }, { title: "Webhook retries" }];
    expect(bestTaskMatch("Add the webhook retries", tasks)).toEqual({ title: "Webhook retries" });
    expect(bestTaskMatch("Refactor billing", tasks)).toBeUndefined();
  });

  it("draft a handoff only when steps are left", () => {
    expect(draftHandoff([{ content: "a", priority: "low", status: "completed" }])).toBeUndefined();
    expect(
      draftHandoff([
        { content: "a", priority: "low", status: "in_progress" },
        { content: "b", priority: "low", status: "pending" },
      ]),
    ).toEqual({ done: "Nothing finished yet.", remaining: "a (in progress); b" });
  });
});

describe("placeholder identity", () => {
  let home: CommonsHome;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    ({ home, cleanup } = await temporaryHome());
  });
  afterEach(() => cleanup());

  it("creates a random member id once, in a 0600 file", async () => {
    const store = new PlaceholderIdentityStore(home);
    expect(await store.load()).toBeUndefined();
    const created = await store.loadOrCreate("Ana");
    expect(created.memberId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await store.loadOrCreate("Bob")).toEqual(created);
    expect((await stat(home.identityFile)).mode & 0o777).toBe(0o600);
  });

  it("refuses a damaged identity file", async () => {
    await writePrivateJson(home.identityFile, { memberId: "has spaces", name: "Ana" });
    await expect(new PlaceholderIdentityStore(home).load()).rejects.toBeInstanceOf(
      IdentityFileError,
    );
  });
});

describe("project ids", () => {
  it("never start with a dash, so they are never read as an option", () => {
    for (let index = 0; index < 2_000; index += 1) {
      expect(randomProjectId()).toMatch(/^[A-Za-z0-9_][A-Za-z0-9_-]{15}$/);
    }
  });
});

describe("invite links", () => {
  it("read the project from the fragment", () => {
    expect(parseInviteLink("https://commons.example/#join=abc_123.s3cr3t")).toEqual({
      project: "abc_123",
    });
    expect(parseInviteLink("https://commons.example/join/abc")).toBeUndefined();
    expect(parseInviteLink("not a link")).toBeUndefined();
  });
});

describe("questions", () => {
  it("take the first answer from any answerer", async () => {
    const broker = new QuestionBroker();
    const slow: Answerer = {
      ask: (_question, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("closed"))),
        ),
    };
    broker.add(slow);
    broker.add({ ask: async () => "yes" });
    expect(await broker.ask({ id: "q", text: "?", choices: YES_NO })).toBe("yes");
  });

  it("resolve undefined when every answerer gives up, or none exists", async () => {
    const broker = new QuestionBroker();
    expect(await broker.ask({ id: "q", text: "?", choices: YES_NO })).toBeUndefined();
    broker.add({ ask: async () => Promise.reject(new Error("input ended")) });
    expect(await broker.ask({ id: "q", text: "?", choices: YES_NO })).toBeUndefined();
  });
});

describe("arguments", () => {
  it("claims take durations and times, up to 7 days", () => {
    const now = Date.UTC(2026, 11, 4, 12);
    expect(parseUntil("2h", now)).toBe(now + 7_200_000);
    expect(parseUntil("90 min", now)).toBe(now + 5_400_000);
    expect(parseUntil("2026-12-05T12:00:00Z", now)).toBe(now + 86_400_000);
    expect(() => parseUntil("8d", now)).toThrow("at most 7 days");
    expect(() => parseUntil("2026-12-01T00:00:00Z", now)).toThrow("in the future");
  });

  it("secrets are named, never echoed", () => {
    expect(findSecret(`token ghp_${"a".repeat(36)}`)).toBe("a GitHub token");
    expect(findSecret("rounded half-even")).toBeUndefined();
  });

  it("adapters start from the Commons folder, not the person's repo", async () => {
    const { home, cleanup } = await temporaryHome();
    try {
      await home.ensure();
      expect(await readJsonFile(join(home.adaptersDir, "package.json"))).toEqual({
        name: "commons-adapters",
        private: true,
      });
      expect((await stat(home.adaptersDir)).mode & 0o777).toBe(0o700);
    } finally {
      await cleanup();
    }
  });

  it("adapters run pinned through npx with install scripts off, unless overridden", () => {
    expect(adapterCommand("claude", undefined, {})).toEqual([
      process.platform === "win32" ? "npx.cmd" : "npx",
      "--yes",
      "--ignore-scripts",
      "--registry=https://registry.npmjs.org/",
      "--package=@agentclientprotocol/claude-agent-acp@0.114.0",
      "--",
      "claude-agent-acp",
    ]);
    expect(adapterCommand("codex", undefined, { COMMONS_ACP_CODEX: "codex-acp --x" })).toEqual([
      "codex-acp",
      "--x",
    ]);
    expect(() => adapterCommand("gemini", undefined, {})).toThrow(
      'does not know the agent "gemini"',
    );
  });
});
