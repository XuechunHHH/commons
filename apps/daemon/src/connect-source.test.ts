// `commons connect notion` and `commons connect github` end to end, in the
// built CLI: without a token it exits 1 with the setup text; against a fake
// Notion API on 127.0.0.1 it writes the events, and a re-run writes none;
// the token goes only to that API and never to disk. Needs the build.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GITHUB_SETUP_TEXT } from "./connect-source.js";
import { NOTION_SETUP_TEXT, NOTION_TEST_API_ENV } from "./connected-sources.js";
import type { CommonsHome } from "./home.js";
import { FAKE_NOTION, startFakeNotion, temporaryHome } from "./test-support.js";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(APP_DIR, "dist", "cli.js");
const TOKEN = "ntn_fake-token-for-tests";

let home: CommonsHome;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
});

afterEach(async () => {
  await cleanup();
});

type Result = { code: number | null; stdout: string; stderr: string };

function cli(args: string[], env: Record<string, string> = {}, stdin = ""): Promise<Result> {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      NOTION_TOKEN: "",
      GITHUB_TOKEN: "",
      COMMONS_HOME: home.root,
      COMMONS_RELAY: "ws://127.0.0.1:9",
      ...env,
    },
  });
  const result: Result = { code: null, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => {
    result.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    result.stderr += chunk;
  });
  child.stdin.end(stdin);
  return new Promise((resolve) =>
    child.on("close", (code) => {
      result.code = code;
      resolve(result);
    }),
  );
}

// A project on this device, without sync, so the import writes locally.
async function localProject(): Promise<string> {
  const created = await cli(["connect", "--new", "Team", "--as", "Ana"]);
  expect(created.code, created.stderr).toBe(0);
  const project = String(/\(([A-Za-z0-9_-]{43})\)/.exec(created.stdout)?.[1]);
  const file = home.projectFile(project);
  const { sync: _sync, ...settings } = JSON.parse(readFileSync(file, "utf8")) as Record<
    string,
    unknown
  >;
  writeFileSync(file, JSON.stringify(settings));
  return project;
}

describe("commons connect notion", () => {
  it("without a token exits 1 and says how to make a read-only connection", async () => {
    const result = await cli(["connect", "notion", FAKE_NOTION.url]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`${NOTION_SETUP_TEXT}\n`);
    expect(result.stderr).toContain("check only Read content");
    expect(result.stderr).toContain("No user information");
    expect(result.stderr).toContain("Content access");
  });

  it("refuses a link that is not Notion's, and flags for projects", async () => {
    const bad = await cli(["connect", "notion", "https://example.com/page"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("not a Notion page or database link");
    const mixed = await cli(["connect", "notion", FAKE_NOTION.url, "--new", "x"]);
    expect(mixed.code).toBe(2);
    const stray = await cli(["connect", "--token-stdin"]);
    expect(stray.code).toBe(2);
  });

  it("imports from a fake Notion API, and a re-run writes none", async () => {
    const project = await localProject();
    const fake = await startFakeNotion();
    try {
      const env = { [NOTION_TEST_API_ENV]: fake.origin };
      const first = await cli(
        ["connect", "notion", FAKE_NOTION.url, "--token-stdin"],
        env,
        `${TOKEN}\n`,
      );
      expect(first.code, first.stderr).toBe(0);
      expect(first.stdout).toContain(`Notion "Team notes": 5 items new or changed, 0 unchanged.`);
      const again = await cli(["connect", "notion", FAKE_NOTION.url], {
        ...env,
        NOTION_TOKEN: TOKEN,
      });
      expect(again.code, again.stderr).toBe(0);
      expect(again.stdout).toContain(`Notion "Team notes": 0 items new or changed, 5 unchanged.`);
      // The token went only to the fake API, and is nowhere on disk or in the output.
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(new Set(fake.requests.map((request) => request.authorization))).toEqual(
        new Set([`Bearer ${TOKEN}`]),
      );
      const sources = readFileSync(home.sourcesFile(project), "utf8");
      expect(sources).not.toContain(TOKEN);
      expect(JSON.parse(sources)).toEqual({
        sources: [
          {
            system: "notion",
            target: FAKE_NOTION.page,
            title: "Team notes",
            cursor: "2026-12-01T10:00:00.000Z",
          },
        ],
      });
      for (const output of [first, again]) {
        expect(output.stdout + output.stderr).not.toContain(TOKEN);
      }
    } finally {
      await fake.close();
    }
  });
});

describe("commons connect notion while another process holds the project", () => {
  it("imports through that process, and the token stays here", async () => {
    const project = await localProject();
    const fake = await startFakeNotion();
    // An agent's commons mcp holds the store, as Claude Code starts it.
    const holder = spawn(process.execPath, [CLI, "mcp", `--project=${project}`], {
      cwd: APP_DIR,
      env: { ...process.env, COMMONS_HOME: home.root, COMMONS_RELAY: "ws://127.0.0.1:9" },
    });
    try {
      const tokenFile = home.socketTokenFile(project);
      for (let waited = 0; !existsSync(tokenFile); waited += 50) {
        expect(waited).toBeLessThan(10_000);
        await sleep(50);
      }
      const env = { [NOTION_TEST_API_ENV]: fake.origin, NOTION_TOKEN: TOKEN };
      const first = await cli(["connect", "notion", FAKE_NOTION.url], env);
      expect(first.code, first.stderr).toBe(0);
      expect(first.stdout).toContain(`Notion "Team notes": 5 items new or changed, 0 unchanged.`);
      expect(first.stdout).toContain("The Commons process that holds the project sends it");
      const again = await cli(["connect", "notion", FAKE_NOTION.url], env);
      expect(again.stdout).toContain(`Notion "Team notes": 0 items new or changed, 5 unchanged.`);
    } finally {
      holder.stdin.end();
      holder.kill();
      await fake.close();
    }
  });
});

describe("commons run with NOTION_TOKEN", () => {
  it("keeps the token out of the agent's environment", async () => {
    await localProject();
    const envFile = join(home.root, "adapter-env.json");
    const adapter = join(APP_DIR, "src", "acp", "fake-adapter.fixture.mjs");
    const run = await cli(
      ["run", "fake", "--adapter", `${process.execPath} ${adapter}`, "--prompt", "Pick a vendor"],
      { NOTION_TOKEN: TOKEN, FAKE_ADAPTER_ENVFILE: envFile },
      "1\n",
    );
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(readFileSync(envFile, "utf8"))).toEqual([]);
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
  });
});

describe("commons connect github", () => {
  it("refuses a bad repo, a classic token, and a board without a token, before any request", async () => {
    const bad = await cli(["connect", "github", "not a repo"]);
    expect(bad.code).toBe(2);
    await localProject();
    const classic = await cli(["connect", "github", "example-org/billing"], {
      GITHUB_TOKEN: `ghp_${"a".repeat(36)}`,
    });
    expect(classic.code).toBe(1);
    expect(classic.stderr).toContain("classic GitHub token");
    expect(classic.stderr).not.toContain("ghp_");
    const board = await cli([
      "connect",
      "github",
      "example-org/billing",
      "--project-board",
      "https://github.com/orgs/example-org/projects/3",
    ]);
    expect(board.code).toBe(1);
    expect(board.stderr).toBe(`${GITHUB_SETUP_TEXT}\n`);
    const notionBoard = await cli([
      "connect",
      "notion",
      FAKE_NOTION.url,
      "--project-board",
      "https://github.com/orgs/example-org/projects/3",
    ]);
    expect(notionBoard.code).toBe(2);
  });
});
