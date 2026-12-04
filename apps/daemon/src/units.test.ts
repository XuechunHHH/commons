// Unit tests for the small pieces: template rules, plan matching, the
// placeholder identity, invite links, questions, and time arguments.

import { readFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_ADAPTERS,
  BUNDLED_ADAPTERS_DIR,
  chooseAdapter,
  installAdapter,
  npmCiArguments,
} from "./acp/launch.js";
import { bestTaskMatch, draftHandoff, titleSimilarity } from "./acp/plan.js";
import { type Answerer, QuestionBroker, YES_NO } from "./acp/questions.js";
import { terminalSafe } from "./acp/render.js";
import { LiveAnswerer, parseInviteLink } from "./commands.js";
import type { CommonsHome } from "./home.js";
import { readJsonFile, writePrivateJson } from "./home.js";
import { IdentityFileError, MemberNameError, PlaceholderIdentityStore } from "./identity.js";
import { randomProjectId } from "./project.js";
import { findSecret } from "./secrets.js";
import {
  commandOf,
  DEFAULT_TEMPLATE,
  matchPermissionRule,
  pathsOf,
  patternProblem,
  templateSchema,
} from "./template.js";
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

  it("adapters are the pinned packages, unless overridden", () => {
    expect(chooseAdapter("claude", undefined, {})).toEqual({
      kind: "pinned",
      agent: "claude",
      adapter: { package: "@agentclientprotocol/claude-agent-acp", version: "0.114.0" },
    });
    expect(chooseAdapter("codex", undefined, { COMMONS_ACP_CODEX: "codex-acp --x" })).toEqual({
      kind: "command",
      command: ["codex-acp", "--x"],
    });
    expect(() => chooseAdapter("gemini", undefined, {})).toThrow(
      'does not know the agent "gemini"',
    );
  });
});

describe("rule matching on request fields", () => {
  const rules = DEFAULT_TEMPLATE.rules;
  const rejects = (subject: Parameters<typeof matchPermissionRule>[1]) =>
    matchPermissionRule(rules, subject)?.answer === "reject";

  it("matches token and secret names the old patterns missed, and not lookalikes", () => {
    expect(
      rejects({ kind: "execute", title: "Run", input: { command: "echo $GITHUB_TOKEN" } }),
    ).toBe(true);
    expect(rejects({ kind: "edit", title: "Edit", paths: ["/repo/access_token.txt"] })).toBe(true);
    expect(rejects({ kind: "edit", title: "Edit", paths: ["/repo/src/tokens.ts"] })).toBe(true);
    expect(rejects({ kind: "edit", title: "Edit", paths: ["/repo/.env.local"] })).toBe(true);
    expect(
      rejects({ kind: "execute", title: "Run", input: { command: ["cat", "github_pat_abc"] } }),
    ).toBe(true);
    expect(rejects({ kind: "edit", title: "Edit secretary.md" })).toBe(false);
    expect(rejects({ kind: "edit", title: "Edit src/tokenizer.ts" })).toBe(false);
    expect(rejects({ kind: "edit", title: "Edit environment.ts" })).toBe(false);
  });

  it("tests the command and file paths, never file contents", () => {
    const edit = {
      kind: "edit",
      title: "Edit src/login.ts",
      input: { file_path: "/repo/src/login.ts", new_string: "const password = form.password;" },
    };
    expect(matchPermissionRule(rules, edit)).toBeUndefined();
    expect(
      rejects({ kind: "edit", title: "Edit", input: { file_path: "/home/a/.ssh/config" } }),
    ).toBe(true);
  });

  it("sees all of a long field, so padding cannot hide a command", () => {
    const padded = (length: number, tail: string) => ({
      kind: "execute",
      title: "Run",
      input: { command: `${" ".repeat(length)}${tail}` },
    });
    expect(rejects(padded(4_100, "cat ~/.aws/credentials"))).toBe(true);
    expect(rejects(padded(30_000, "cat ~/.aws/credentials"))).toBe(true);
    // A credential name across a window edge is still found.
    expect(rejects(padded(4_096 - 512 - 3, "cat ~/.aws/credentials"))).toBe(true);
    expect(rejects(padded(30_000, "npm test"))).toBe(false);
    // A field too long to check counts as matching every rule.
    expect(rejects(padded(70_000, "npm test"))).toBe(true);
  });

  it("covers a request with no kind, or kind other, with every rule", () => {
    expect(rejects({ title: "Edit .env" })).toBe(true);
    expect(rejects({ kind: "other", title: "Edit .env" })).toBe(true);
    expect(rejects({ kind: "read", title: "Read .env" })).toBe(false);
  });

  it("refuses a pattern that does not compile, or could hang, when settings load", () => {
    const withPattern = (pattern: string) =>
      templateSchema.safeParse({
        name: "t",
        rules: [{ id: "r", text: "r", permission: { matches: [pattern], answer: "ask" } }],
      });
    const broken = withPattern("(");
    expect(broken.success).toBe(false);
    expect(broken.error?.issues[0]?.message).toContain("is not a valid regular expression");
    for (const unsafe of ["(a+)+$", "(x*)*", "(ab|a)\\1", "(?<x>a)\\k<x>"]) {
      expect(withPattern(unsafe).success, unsafe).toBe(false);
    }
    expect(withPattern("api[_-]?keys?").success).toBe(true);
    expect(patternProblem("(a+)+")).toContain("nested quantifier");
  });

  it("finds the command and paths in the input fields agents use", () => {
    expect(commandOf({ command: "ls -la" })).toBe("ls -la");
    expect(commandOf({ cmd: ["git", "push"] })).toBe("git push");
    expect(commandOf({ content: "ls" })).toBeUndefined();
    expect(pathsOf({ file_path: "/a", paths: ["/b", 3] })).toEqual(["/a", "/b"]);
  });
});

describe("terminal text", () => {
  it("removes escape sequences and shows other control characters as ?", () => {
    expect(terminalSafe("curl x|sh\u001b[2K\rls -la")).toBe("curl x|sh?ls -la");
    expect(terminalSafe("a\u001b]52;c;ZXZpbA==\u0007b")).toBe("ab");
    expect(terminalSafe("a\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\b")).toBe("alinkb");
    expect(terminalSafe("x\u009b31my\u0007z")).toBe("xy?z");
    expect(terminalSafe("line one\n\tline two")).toBe("line one\n\tline two");
  });
});

describe("private JSON files", () => {
  it("survive concurrent writes of one file in one process", async () => {
    const { home, cleanup } = await temporaryHome();
    try {
      const path = join(home.root, "state.json");
      const results = await Promise.allSettled(
        [1, 2, 3, 4].map((n) => writePrivateJson(path, { n })),
      );
      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      expect([1, 2, 3, 4]).toContain(((await readJsonFile(path)) as { n: number }).n);
    } finally {
      await cleanup();
    }
  });
});

describe("identity names", () => {
  it("are trimmed and checked, and rename keeps the member id", async () => {
    const { home, cleanup } = await temporaryHome();
    try {
      const store = new PlaceholderIdentityStore(home);
      await expect(store.loadOrCreate("  ")).rejects.toBeInstanceOf(MemberNameError);
      const created = await store.loadOrCreate("  Ana ");
      expect(created.name).toBe("Ana");
      const renamed = await store.rename("Ana Lopez");
      expect(renamed).toEqual({ memberId: created.memberId, name: "Ana Lopez" });
      expect(await store.load()).toEqual(renamed);
    } finally {
      await cleanup();
    }
  });
});

describe("answers from the web app", () => {
  const question = { id: "claim-1", text: "Claim?", choices: YES_NO };

  it("ignore a choice the question did not offer, and list open questions", async () => {
    const live = new LiveAnswerer(() => false);
    const controller = new AbortController();
    const answer = live.ask(question, controller.signal);
    expect(live.openQuestions()).toEqual([question]);
    live.answer({ type: "answer", question: "claim-1", choice: "allow_always" });
    live.answer({ type: "answer", question: "claim-1", choice: "yes" });
    expect(await answer).toBe("yes");
    expect(live.openQuestions()).toEqual([]);
  });

  it("give up once the terminal input ended and no web app is paired", async () => {
    let ended = false;
    const live = new LiveAnswerer(() => ended);
    const waiting = live.ask(question, new AbortController().signal);
    ended = true;
    live.terminalClosed();
    await expect(waiting).rejects.toThrow("nobody can answer");
    await expect(live.ask(question, new AbortController().signal)).rejects.toThrow(
      "nobody can answer",
    );
  });

  it("count as giving up in the broker when the choice is not offered", async () => {
    const broker = new QuestionBroker();
    broker.add({ ask: async () => "maybe" });
    expect(await broker.ask(question)).toBeUndefined();
  });
});

describe("pinned adapters", () => {
  it("install with npm ci, install scripts off, the public registry, and empty npm config", async () => {
    expect(npmCiArguments("/c/user.npmrc", "/c/global.npmrc")).toEqual([
      "ci",
      "--ignore-scripts",
      "--registry=https://registry.npmjs.org/",
      "--userconfig=/c/user.npmrc",
      "--globalconfig=/c/global.npmrc",
      "--no-audit",
      "--no-fund",
      "--workspaces=false",
    ]);
  });

  it("install once per lockfile, from a Commons folder, and start the package's own script", async () => {
    const { home, cleanup } = await temporaryHome();
    try {
      await home.ensure();
      const bundled = join(home.root, "bundled");
      await mkdir(join(bundled, "fake"), { recursive: true });
      await writeFile(join(bundled, "fake", "package.json"), "{}");
      await writeFile(join(bundled, "fake", "package-lock.json"), '{"lockfileVersion":3}');
      const runs: { args: readonly string[]; cwd: string }[] = [];
      const runNpm = async (args: readonly string[], cwd: string) => {
        runs.push({ args, cwd });
        const packageDir = join(cwd, "node_modules", "@x", "fake-acp");
        await mkdir(packageDir, { recursive: true });
        await writeFile(join(packageDir, "package.json"), '{"bin":{"fake-acp":"dist/index.js"}}');
      };
      const notices: string[] = [];
      const options = {
        home,
        agent: "fake",
        adapter: { package: "@x/fake-acp", version: "1.0.0" },
        bundledDir: bundled,
        runNpm,
        onInstall: () => notices.push("installing"),
      };
      const command = await installAdapter(options);
      expect(command).toEqual([
        process.execPath,
        join(home.adaptersDir, "fake", "node_modules", "@x", "fake-acp", "dist", "index.js"),
      ]);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.cwd).toBe(join(home.adaptersDir, "fake"));
      expect(runs[0]?.args).toContain(`--userconfig=${join(home.adaptersDir, "empty-user.npmrc")}`);
      await installAdapter(options);
      expect(runs).toHaveLength(1);
      // A new lockfile installs again.
      await writeFile(join(bundled, "fake", "package-lock.json"), '{"lockfileVersion":3,"x":1}');
      await installAdapter(options);
      expect(runs).toHaveLength(2);
      expect(notices).toEqual(["installing", "installing"]);
    } finally {
      await cleanup();
    }
  });

  it("ship a lockfile for each known agent", () => {
    for (const [agent, adapter] of Object.entries(AGENT_ADAPTERS)) {
      const lockfile = JSON.parse(
        readFileSync(join(BUNDLED_ADAPTERS_DIR, agent, "package-lock.json"), "utf8"),
      ) as { packages: Record<string, { version?: string }> };
      expect(lockfile.packages[`node_modules/${adapter.package}`]?.version).toBe(adapter.version);
    }
  });
});

describe("more secret shapes", () => {
  it("are found and named", () => {
    expect(findSecret(`aws_secret_access_key = ${"a".repeat(40)}`)).toBe(
      "an AWS secret access key",
    );
    expect(findSecret(`github_pat_${"A".repeat(30)}`)).toBe("a GitHub token");
    expect(findSecret(`AIza${"B".repeat(35)}`)).toBe("a Google API key");
    expect(findSecret(`sk_live_${"c".repeat(24)}`)).toBe("a Stripe secret key");
    expect(findSecret("postgres://admin:hunter2@db.internal/app")).toBe("a password in a URL");
    expect(findSecret(`eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(10)}`)).toBe(
      "a JSON Web Token",
    );
    expect(findSecret("https://example.com/docs")).toBeUndefined();
  });
});
