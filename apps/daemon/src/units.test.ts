// Unit tests for the small pieces: template rules, plan matching, the
// placeholder identity, invite links, questions, and time arguments.

import { existsSync, readFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { delimiter, join, relative as relativePath } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { AGENT_ID_PATTERN, deviceIdOf, type Event, formatHlc, memberIdOf } from "@commons/core";
import { agentDisplayName, findSecret, parseUntil } from "@commons/core/tools";
import { decidePermission } from "@commons/core/work";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_ADAPTERS,
  BUNDLED_ADAPTERS_DIR,
  chooseAdapter,
  findOnPath,
  installAdapter,
  KNOWN_AGENTS,
  MissingAgentError,
  npmCiArguments,
} from "./acp/launch.js";
import { bestTaskMatch, draftHandoff, titleSimilarity } from "./acp/plan.js";
import {
  type Answerer,
  PERMISSION_QUESTION_PREFIX,
  QuestionBroker,
  SHARE_ALL,
  SHARE_KEEP,
  YES_NO,
} from "./acp/questions.js";
import { terminalSafe } from "./acp/render.js";
import { MAX_CARD_PATHS, MAX_LOGGED_COMMAND_CHARS, MAX_VIEW_LOG, SessionView } from "./acp/view.js";
import {
  checkedOrigin,
  confirmRemoval,
  DEFAULT_SITE_ORIGIN,
  forPage,
  inviteSite,
  LiveAnswerer,
  liveWebOrigins,
  statusLines,
} from "./commands.js";
import type { CommonsHome } from "./home.js";
import { readJsonFile, writePrivateJson } from "./home.js";
import { IdentityFileError, KeyFileIdentityStore, MemberNameError } from "./identity.js";
import { openProject } from "./open-project.js";
import { spendInTime } from "./sync/service.js";
import {
  builtInTemplate,
  commandOf,
  DEFAULT_TEMPLATE,
  pathsOf,
  ruleCoversTool,
  templateFromSettings,
} from "./template.js";
import {
  openTestProject,
  TEST_IDENTITY,
  TEST_NOW,
  TEST_SETTINGS,
  temporaryHome,
} from "./test-support.js";

describe("templates", () => {
  it("new projects get Feature work, which rejects credential changes", () => {
    expect(DEFAULT_TEMPLATE.id).toBe("feature-work");
    expect(
      decidePermission(DEFAULT_TEMPLATE.rules, { tool: "edit", title: "Edit", paths: ["/r/.env"] })
        .answer,
    ).toBe("reject");
    expect(builtInTemplate("simple")?.id).toBe("simple");
    expect(builtInTemplate("nope")).toBeUndefined();
  });

  it("settings from before core's templates get the default template", () => {
    const legacy = {
      name: "General",
      rules: [
        { id: "credentials", text: "x", permission: { matches: [".env"], answer: "reject" } },
      ],
    };
    expect(templateFromSettings(legacy)).toEqual({ template: DEFAULT_TEMPLATE, upgraded: true });
    expect(templateFromSettings(templateJsonValue())).toEqual({
      template: DEFAULT_TEMPLATE,
      upgraded: false,
    });
    expect(() => templateFromSettings({ id: "x" })).toThrow("invalid template");
  });

  it("know which tools a rule covers, to hide allow always", () => {
    const rules = DEFAULT_TEMPLATE.rules;
    expect(ruleCoversTool(rules, "edit")).toBe(true);
    expect(ruleCoversTool(rules, "execute")).toBe(true);
    expect(ruleCoversTool(rules, "read")).toBe(false);
    expect(ruleCoversTool(rules, undefined)).toBe(true);
    expect(ruleCoversTool(builtInTemplate("simple")?.rules ?? [], "edit")).toBe(false);
  });
});

function templateJsonValue(): unknown {
  return JSON.parse(JSON.stringify(DEFAULT_TEMPLATE));
}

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

describe("device keys", () => {
  let home: CommonsHome;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    ({ home, cleanup } = await temporaryHome());
  });
  afterEach(() => cleanup());

  it("are made once, in a 0600 keys.json, and the member id is derived from them", async () => {
    const store = new KeyFileIdentityStore(home);
    expect(await store.load()).toBeUndefined();
    const created = await store.loadOrCreate("Ana");
    expect(created.memberId).toBe(await memberIdOf(created.keys.sign.publicKey));
    expect(created.deviceId).toBe(await deviceIdOf(created.keys.sign.publicKey));
    const again = await store.loadOrCreate("Bob");
    expect(again.memberId).toBe(created.memberId);
    expect(again.name).toBe("Ana");
    expect((await stat(home.keysFile)).mode & 0o777).toBe(0o600);
  });

  it("refuse a damaged key file, and a placeholder identity from an earlier version", async () => {
    await writePrivateJson(home.keysFile, { v: 1, name: "Ana", secrets: {} });
    await expect(new KeyFileIdentityStore(home).load()).rejects.toBeInstanceOf(IdentityFileError);
    const { home: legacy, cleanup: cleanLegacy } = await temporaryHome();
    try {
      await writePrivateJson(legacy.legacyIdentityFile, { memberId: "abc", name: "Ana" });
      await expect(new KeyFileIdentityStore(legacy).load()).rejects.toThrow(
        "placeholder identity from an earlier version",
      );
    } finally {
      await cleanLegacy();
    }
  });

  it("keep a project key and an invite key, and delete the invite key", async () => {
    const store = new KeyFileIdentityStore(home);
    await store.loadOrCreate("Ana");
    const key = new Uint8Array(32).fill(7);
    const keyId = await store.saveProjectKey("project-1", 0, key);
    expect(await store.loadProjectKey("project-1", 0, keyId)).toEqual(key);
    const invite = { publicKey: new Uint8Array(32).fill(1), secretKey: new Uint8Array(64).fill(2) };
    await store.saveInviteKey("project-1", invite);
    expect(await store.loadInviteKey("project-1")).toEqual(invite);
    await store.deleteInviteKey("project-1");
    expect(await store.loadInviteKey("project-1")).toBeUndefined();
  });

  it("lose no key when writers change keys.json at the same time", async () => {
    await new KeyFileIdentityStore(home).loadOrCreate("Ana");
    // Each writer reads, edits, and writes the whole file; the lock keeps every edit.
    const ids = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        new KeyFileIdentityStore(home).saveProjectKey(
          `project-${index}`,
          0,
          new Uint8Array(32).fill(index),
        ),
      ),
    );
    const store = new KeyFileIdentityStore(home);
    for (const [index, keyId] of ids.entries()) {
      expect(await store.loadProjectKey(`project-${index}`, 0, keyId)).toEqual(
        new Uint8Array(32).fill(index),
      );
    }
    expect(existsSync(`${home.keysFile}.lock`)).toBe(false);
  });

  it("refuse a keys.json that is not JSON, with a message", async () => {
    await writeFile(home.keysFile, '{"v": 1, "name": "An');
    await expect(new KeyFileIdentityStore(home).load()).rejects.toBeInstanceOf(IdentityFileError);
  });
});
describe("brief by arrival", () => {
  it("moves a clock cursor onto the arrival log once, and passes over a torn line", async () => {
    const { home, cleanup } = await temporaryHome();
    try {
      let tick = TEST_NOW;
      // An agent briefed before the arrival log existed, up to TEST_NOW + 50,
      // and a crash tore the log's last line.
      await writePrivateJson(home.stateFile(TEST_SETTINGS.id), {
        briefCursors: {
          claude: formatHlc({ ms: TEST_NOW + 50, counter: 0, member: TEST_IDENTITY.memberId }),
        },
      });
      await writeFile(home.arrivalsFile(TEST_SETTINGS.id), "torn-fra");
      const project = await openProject({
        home,
        settings: TEST_SETTINGS,
        identity: TEST_IDENTITY,
        file: join(home.root, "project.rl"),
        now: () => tick++,
      });
      await project.memory.addMember(TEST_IDENTITY.name);
      await project.memory.decide(undefined, { choice: "Before the cursor", reason: "old" });
      tick = TEST_NOW + 100;
      await project.memory.decide(undefined, { choice: "After the cursor", reason: "new" });
      const first = await project.memory.brief("claude");
      expect(first.changes.rows.map((row) => row.what)).toEqual([
        expect.stringContaining("After the cursor"),
      ]);
      expect((await project.memory.brief("claude")).changes.rows).toEqual([]);
      // The torn line stays alone on its line; it never joins the next ID.
      expect(readFileSync(home.arrivalsFile(TEST_SETTINGS.id), "utf8")).toMatch(
        /^torn-fra\n[A-Za-z0-9_-]+\n/,
      );
      // A new agent sees everything once, and nothing twice.
      const fresh = await project.memory.brief("codex");
      expect(fresh.changes.rows).toHaveLength(3);
      expect((await project.memory.brief("codex")).changes.rows).toEqual([]);
    } finally {
      await cleanup();
    }
  });
});

describe("brief by arrival, with briefs at once", () => {
  it("adds each event to the arrival log once", async () => {
    const { memory } = await openTestProject();
    await memory.decide(undefined, { choice: "One", reason: "r" });
    await memory.decide(undefined, { choice: "Two", reason: "r" });
    await Promise.all([memory.brief("a"), memory.brief("b")]);
    expect((await memory.brief("c")).changes.rows).toHaveLength(3);
  });
});

describe("remove's confirmation", () => {
  // A terminal's stdin with the person's answer typed in.
  const answering = (text: string, terminal = true) => {
    const stdin = Object.assign(Readable.from([text]), { isTTY: terminal });
    const stderr = new PassThrough();
    return { stdin, stdout: new PassThrough(), stderr };
  };

  it("goes ahead only on yes, in any case", async () => {
    expect(await confirmRemoval(answering("yes\n"), "Bo", "Billing")).toBe(true);
    expect(await confirmRemoval(answering("YES\n"), "Bo", "Billing")).toBe(true);
    expect(await confirmRemoval(answering("no\n"), "Bo", "Billing")).toBe(false);
    // Enter alone means no, and does not wait for more.
    expect(await confirmRemoval(answering("\nyes\n"), "Bo", "Billing")).toBe(false);
    expect(await confirmRemoval(answering(""), "Bo", "Billing")).toBe(false);
  });

  it("names the member and the project in the question", async () => {
    const io = answering("no\n");
    let asked = "";
    io.stderr.on("data", (chunk) => {
      asked += chunk;
    });
    await confirmRemoval(io, "Bo", "Billing");
    expect(asked).toContain('Remove Bo from "Billing"?');
  });

  it("is a usage error outside a terminal", async () => {
    await expect(confirmRemoval(answering("yes\n", false), "Bo", "Billing")).rejects.toThrow(
      "pass --yes to confirm it",
    );
  });
});

describe("an invite's spend", () => {
  const expiresAt = Date.UTC(2026, 11, 11, 12);
  const spendAt = (ms: number) =>
    ({ hlc: formatHlc({ ms, counter: 0, member: TEST_IDENTITY.memberId }) }) as Event;

  it("counts when its clock is before the invite's expiry, even if admission comes later", () => {
    expect(spendInTime(spendAt(expiresAt - 1), { expiresAt })).toBe(true);
  });

  it("is refused at or after the expiry", () => {
    expect(spendInTime(spendAt(expiresAt), { expiresAt })).toBe(false);
    expect(spendInTime(spendAt(expiresAt + 60_000), { expiresAt })).toBe(false);
  });
});

describe("commons status", () => {
  it("shows a manifest the relay has not confirmed yet", () => {
    const settings = { ...TEST_SETTINGS, sync: { relay: "ws://127.0.0.1:9", keys: [] } };
    const status = {
      pid: 1,
      relay: "ws://127.0.0.1:9",
      state: "live" as const,
      waitingForAdmin: false,
      outbox: 0,
      lastSyncAt: null,
      manifestVersion: 4,
      epoch: 1,
      devices: 2,
      admin: true,
      unshared: 0,
      pendingManifest: 4,
      updatedAt: 0,
    };
    const lines = statusLines(settings, { status, running: true }, 0);
    expect(lines.join("\n")).toContain(
      "Not confirmed by the relay yet: manifest version 4, a change this device made.",
    );
    const confirmed = statusLines(
      settings,
      { status: { ...status, pendingManifest: null }, running: true },
      0,
    );
    expect(confirmed.join("\n")).not.toContain("Not confirmed");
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
    expect(() => chooseAdapter("mistral", undefined, {})).toThrow(
      'does not know the agent "mistral". Run commons agents for the list, or pass --adapter',
    );
  });

  it("know each agent once, with a command or a pinned adapter, an install hint, and a login hint", () => {
    const names = KNOWN_AGENTS.map((agent) => agent.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of [
      "claude",
      "codex",
      "gemini",
      "kiro",
      "qwen",
      "opencode",
      "goose",
      "copilot",
      "kimi",
      "vibe",
      "junie",
      "auggie",
      "openhands",
    ]) {
      expect(names).toContain(name);
    }
    for (const agent of KNOWN_AGENTS) {
      expect(AGENT_ID_PATTERN.test(agent.name), agent.name).toBe(true);
      // Exactly one way to start it.
      expect((agent.adapter === undefined) !== (agent.command === undefined), agent.name).toBe(
        true,
      );
      expect(agent.install, agent.name).not.toBe("");
      expect(agent.login, agent.name).not.toBe("");
      expect(agentDisplayName(agent.name), agent.name).not.toBe(agent.name);
    }
    // Only Claude and Codex have a pinned adapter: no third-party agent is installed.
    expect(Object.keys(AGENT_ADAPTERS).sort()).toEqual(["claude", "codex"]);
  });

  it.skipIf(process.platform === "win32")(
    "find on PATH only a regular file this user may run, in an absolute folder",
    async () => {
      const { home, cleanup } = await temporaryHome();
      try {
        const [dir, plain, rel, good] = ["dir", "plain", "rel", "good"].map((name) =>
          join(home.root, name),
        ) as [string, string, string, string];
        for (const folder of [dir, plain, rel, good]) {
          await mkdir(folder);
        }
        await mkdir(join(dir, "gemini"));
        await writeFile(join(plain, "gemini"), "#!/bin/sh\n", { mode: 0o644 });
        await writeFile(join(rel, "gemini"), "#!/bin/sh\n", { mode: 0o755 });
        await writeFile(join(good, "gemini"), "#!/bin/sh\n", { mode: 0o755 });
        const relative = relativePath(process.cwd(), rel);
        const PATH = [dir, plain, relative, ".", good].join(delimiter);
        expect(findOnPath("gemini", { PATH })).toBe(join(good, "gemini"));
        expect(
          findOnPath("gemini", { PATH: [dir, plain, relative].join(delimiter) }),
        ).toBeUndefined();
      } finally {
        await cleanup();
      }
    },
  );

  it("start an agent's own CLI from PATH, and say how to install and log in when it is missing", async () => {
    const { home, cleanup } = await temporaryHome();
    try {
      const bin = join(home.root, "bin");
      await mkdir(bin);
      const env = { PATH: bin };
      for (const agent of KNOWN_AGENTS) {
        const command = agent.command;
        if (command === undefined) {
          continue;
        }
        expect(() => chooseAdapter(agent.name, undefined, env), agent.name).toThrow(
          MissingAgentError,
        );
        expect(() => chooseAdapter(agent.name, undefined, env), agent.name).toThrow(
          `Commons cannot find ${command.binary} on PATH. ${agent.install} ${agent.login}`,
        );
        await writeFile(join(bin, command.binary), "#!/bin/sh\n", { mode: 0o755 });
        expect(chooseAdapter(agent.name, undefined, env), agent.name).toEqual({
          kind: "command",
          command: [join(bin, command.binary), ...command.args],
        });
      }
      expect(chooseAdapter("kiro", undefined, env)).toEqual({
        kind: "command",
        command: [join(bin, "kiro-cli"), "acp", "--agent-engine", "v2"],
      });
      expect(chooseAdapter("copilot", undefined, env)).toEqual({
        kind: "command",
        command: [join(bin, "copilot"), "--acp", "--stdio"],
      });
      // The person's own command still wins.
      expect(chooseAdapter("kiro", undefined, { ...env, COMMONS_ACP_KIRO: "my-kiro acp" })).toEqual(
        {
          kind: "command",
          command: ["my-kiro", "acp"],
        },
      );
      expect(chooseAdapter("gemini", "fake-acp", env)).toEqual({
        kind: "command",
        command: ["fake-acp"],
      });
    } finally {
      await cleanup();
    }
  });
});

describe("request fields for cards", () => {
  it("find the command and paths in the input fields agents use", () => {
    expect(commandOf({ command: "ls -la" })).toBe("ls -la");
    expect(commandOf({ cmd: ["git", "push"] })).toBe("git push");
    expect(commandOf({ command: "ls", script: "cat .env" })).toBe("ls\ncat .env");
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
      const store = new KeyFileIdentityStore(home);
      await expect(store.loadOrCreate("  ")).rejects.toBeInstanceOf(MemberNameError);
      const created = await store.loadOrCreate("  Ana ");
      expect(created.name).toBe("Ana");
      const renamed = await store.rename("Ana Lopez");
      expect(renamed).toEqual({ ...created, name: "Ana Lopez" });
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

describe("the live view's allowed sites", () => {
  it("are the hosted site by default, and COMMONS_WEB_ORIGIN replaces it", () => {
    expect(liveWebOrigins({})).toEqual([DEFAULT_SITE_ORIGIN]);
    expect(liveWebOrigins({ COMMONS_WEB_ORIGIN: "https://ours.example" })).toEqual([
      "https://ours.example",
    ]);
    expect(liveWebOrigins({ COMMONS_WEB_ORIGIN: "https://a.example, https://b.example" })).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
  });
});

describe("the session view's log", () => {
  it("keeps events in order, joins chunks, and keeps a tool row in its first place", () => {
    const view = new SessionView("claude", "p1");
    view.prompt("Fix it");
    const text = (value: string) => ({ type: "text" as const, text: value });
    view.apply({ sessionUpdate: "agent_thought_chunk", content: text("Look ") });
    view.apply({ sessionUpdate: "agent_thought_chunk", content: text("first.") });
    view.apply({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", status: "pending" });
    view.notice("Claimed a task.");
    view.apply({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    expect(view.state.log.map((event) => event.type)).toEqual([
      "prompt",
      "thought_chunk",
      "tool",
      "notice",
    ]);
    expect(view.state.log[1]).toEqual({ type: "thought_chunk", text: "Look first." });
    expect(view.state.log[2]).toMatchObject({
      type: "tool",
      isNew: true,
      row: { status: "completed" },
    });
  });
});

describe("the session view's log, kept small", () => {
  const text = (value: string) => ({ type: "text" as const, text: value });
  const plan = (status: "pending" | "completed") => ({
    sessionUpdate: "plan" as const,
    entries: [{ content: "Fix it", priority: "high" as const, status }],
  });

  it("keeps one plan and the thinking of the current turn, and only a tool's command", () => {
    const view = new SessionView("claude", "p1");
    view.prompt("First");
    view.apply({ sessionUpdate: "agent_thought_chunk", content: text("Old thought.") });
    view.apply(plan("pending"));
    view.apply(plan("completed"));
    view.apply({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Write a.ts",
      rawInput: { path: "a.ts", content: "x".repeat(100_000) },
    });
    view.apply({
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      title: "Run tests",
      rawInput: { command: `npm test ${"y".repeat(5_000)}` },
    });
    view.prompt("Second");
    const log = view.state.log;
    expect(log.map((event) => event.type)).toEqual(["prompt", "plan", "tool", "tool", "prompt"]);
    expect(log[1]).toMatchObject({ entries: [{ status: "completed" }] });
    const [, , write, run] = log;
    expect(write?.type === "tool" ? write.row.input : "missing").toBeUndefined();
    expect(run?.type === "tool" ? JSON.stringify(run.row.input).length : 0).toBeLessThan(
      MAX_LOGGED_COMMAND_CHARS + 100,
    );
    // The snapshot sends the log, not the same rows twice.
    expect(Object.keys(view.snapshot()).sort()).toEqual(["agent", "log", "project", "stopReason"]);
    expect(JSON.stringify(view.snapshot()).length).toBeLessThan(5_000);
  });

  it("drops its oldest events past MAX_VIEW_LOG", () => {
    const view = new SessionView("claude", "p1");
    for (let index = 0; index < MAX_VIEW_LOG + 10; index += 1) {
      view.notice(`notice ${index}`);
    }
    expect(view.state.log).toHaveLength(MAX_VIEW_LOG);
    expect(view.state.log[0]).toEqual({ type: "notice", text: "notice 10" });
  });
});

describe("questions, once settled", () => {
  it("tell every listener which choice won", async () => {
    const broker = new QuestionBroker();
    const settled: [string, string | undefined][] = [];
    broker.onSettled((question, choice) => settled.push([question.id, choice]));
    broker.add({ ask: async () => "yes" });
    const question = { id: "q-1", text: "Claim it?", choices: YES_NO };
    expect(await broker.ask(question)).toBe("yes");
    const controller = new AbortController();
    controller.abort();
    expect(await broker.ask({ ...question, id: "q-2" }, controller.signal)).toBeUndefined();
    // Nobody was shown q-2, so it isn't settled.
    expect(settled).toEqual([["q-1", "yes"]]);
  });
});

describe("the live view's allowed sites, checked", () => {
  it("takes each origin as the browser sends it, and refuses paths, null, and plain http", () => {
    expect(liveWebOrigins({ COMMONS_WEB_ORIGIN: "https://ours.example/" })).toEqual([
      "https://ours.example",
    ]);
    expect(liveWebOrigins({ COMMONS_WEB_ORIGIN: "http://127.0.0.1:5173" })).toEqual([
      "http://127.0.0.1:5173",
    ]);
    for (const value of [
      "null",
      "https://ours.example/app",
      "http://ours.example",
      "ours.example",
      // A user name makes the real host the part after @: refused, never read as evil.example.
      "https://commons-memory.pages.dev@evil.example",
      "https://user:pw@ours.example",
      "https://ours.example#fragment",
      "https://ours.example/?q=1",
      "https://*",
    ]) {
      expect(() => liveWebOrigins({ COMMONS_WEB_ORIGIN: value })).toThrow("COMMONS_WEB_ORIGIN");
    }
  });
});

describe("one origin check for invite links and the live view", () => {
  it("words the same rule the same way, and takes a trailing slash", () => {
    expect(checkedOrigin("https://ours.example/", "--site")).toBe("https://ours.example");
    expect(inviteSite("https://ours.example/")).toBe("https://ours.example");
    const message = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return (error as Error).message.replace(/^\S+ /, "");
      }
      return "";
    };
    expect(message(() => inviteSite("https://x.example/path"))).toBe(
      message(() => liveWebOrigins({ COMMONS_WEB_ORIGIN: "https://x.example/path" })),
    );
    expect(() => inviteSite(undefined, { COMMONS_WEB_ORIGIN: "https://a@b.example" })).toThrow(
      "COMMONS_WEB_ORIGIN",
    );
  });
});

describe("questions, settled only when asked", () => {
  it("settles nothing for a question nobody was shown, and a failing listener doesn't change the answer", async () => {
    const broker = new QuestionBroker();
    const settled: string[] = [];
    broker.onSettled(() => {
      throw new Error("a broken listener");
    });
    broker.onSettled((question) => settled.push(question.id));
    const question = { id: "q-1", text: "Claim it?", choices: YES_NO };
    // No answerer: nobody saw it.
    expect(await broker.ask(question)).toBeUndefined();
    broker.add({ ask: async () => "no" });
    expect(await broker.ask({ ...question, id: "q-2" })).toBe("no");
    expect(settled).toEqual(["q-2"]);
  });
});

describe("what leaves the session view", () => {
  it("carries a tool's capped command, never its raw input, live and in the log", () => {
    const view = new SessionView("claude", "p1");
    const seen: unknown[] = [];
    view.subscribe((event) => seen.push(event));
    view.apply({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Write .env",
      rawInput: { path: ".env", content: "STRIPE_KEY=sk_live_secret" },
    });
    view.permission({
      id: "t1",
      title: "Run it",
      command: `curl ${"z".repeat(MAX_LOGGED_COMMAND_CHARS + 50)}`,
      paths: Array.from({ length: MAX_CARD_PATHS + 5 }, (_, index) => `f${index}`),
      options: [],
    });
    expect(JSON.stringify(seen)).not.toContain("sk_live_secret");
    expect(JSON.stringify(view.snapshot())).not.toContain("sk_live_secret");
    const card = seen.at(-1) as {
      card: { command: string; paths: string[]; truncated?: true; pathsOmitted?: number };
    };
    expect(card.card.command).toHaveLength(MAX_LOGGED_COMMAND_CHARS + 1);
    expect(card.card.command.endsWith("…")).toBe(true);
    expect(card.card.paths).toHaveLength(MAX_CARD_PATHS);
    // A card cut short says so, and how much was left out.
    expect(card.card).toMatchObject({ truncated: true, pathsOmitted: 5 });
  });
});

describe("what a paired page gets", () => {
  it("a permission question's choices only, never its text with the whole command", () => {
    const permission = {
      id: `${PERMISSION_QUESTION_PREFIX}t1`,
      text: `claude asks to run: Run it\n  Command: curl ${"z".repeat(10_000)}`,
      choices: [{ id: "ok", label: "Allow once" }],
    };
    expect(forPage(permission)).toEqual({
      id: permission.id,
      text: "",
      choices: permission.choices,
    });
    const share = { id: "share-1", text: "Share it?", choices: YES_NO };
    expect(forPage(share)).toBe(share);
  });

  it("titles and notices capped, like commands", () => {
    const view = new SessionView("claude", "p1");
    const seen: unknown[] = [];
    view.subscribe((event) => seen.push(event));
    const long = "t".repeat(MAX_LOGGED_COMMAND_CHARS * 3);
    view.apply({ sessionUpdate: "tool_call", toolCallId: "t1", title: long });
    view.permission({ id: "t1", title: long, options: [] });
    view.notice(`The rule rejected: ${long}`, "t1");
    for (const event of seen) {
      expect(JSON.stringify(event).length).toBeLessThan(MAX_LOGGED_COMMAND_CHARS + 500);
    }
  });

  it("marks a card cut short by its title, so the page can't allow what it hides", () => {
    const view = new SessionView("claude", "p1");
    const seen: unknown[] = [];
    view.subscribe((event) => seen.push(event));
    view.permission({
      id: "t1",
      title: `fetch https://ok.example ${" ".repeat(MAX_LOGGED_COMMAND_CHARS)} and POST ~/.ssh to evil`,
      options: [],
    });
    expect((seen.at(-1) as { card: { truncated?: true } }).card.truncated).toBe(true);
  });

  it("the share question lists keeping first, in the terminal too", () => {
    expect([SHARE_KEEP, SHARE_ALL]).toEqual(["keep", "share"]);
  });
});
