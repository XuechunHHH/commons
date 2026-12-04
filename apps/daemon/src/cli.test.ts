// The built CLI end to end, in child processes: `connect` creates a local
// project, `run` starts a stand-in ACP adapter that reaches the project's
// memory through `commons mcp` (which passes through to the `run` process),
// and afterwards a plain `commons mcp` opens the store itself and finds the
// decision. Needs the build (`tsc -b`), which `npm run check` runs first.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommonsHome } from "./home.js";
import { temporaryHome } from "./test-support.js";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(APP_DIR, "dist", "cli.js");
const FAKE_ADAPTER = join(APP_DIR, "src", "acp", "fake-adapter.fixture.mjs");

let home: CommonsHome;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
});

afterEach(async () => {
  await cleanup();
});

function cli(
  args: string[],
  stdin = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: APP_DIR,
      env: { ...process.env, COMMONS_HOME: home.root },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(stdin);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("commons CLI", () => {
  it("is built", () => {
    expect(existsSync(CLI), "run tsc -b first").toBe(true);
  });

  it("connect, run, and mcp work together", async () => {
    const missing = await cli(["run", "claude"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('Run "commons connect" first');

    const connected = await cli([
      "connect",
      "--new",
      "Billing rewrite",
      "--goal",
      "Stripe by January",
      "--as",
      "Ana",
    ]);
    expect(connected.code, connected.stderr).toBe(0);
    const project = /\(([A-Za-z0-9_-]{16})\)/.exec(connected.stdout)?.[1];
    expect(project).toBeDefined();

    const invite = await cli(["connect", `https://commons.example/#join=${project}.secret`]);
    expect(invite.code).toBe(2);
    expect(invite.stdout).toContain("needs sync");

    const unknown = await cli(["run", "gemini"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toBe(
      'Commons does not know the agent "gemini". Use claude or codex, or pass --adapter with an ACP command.\n',
    );
    const missingBinary = await cli([
      "run",
      "claude",
      "--adapter",
      "commons-no-such-adapter",
      "--prompt",
      "hi",
    ]);
    expect(missingBinary.code).toBe(1);
    expect(missingBinary.stderr).toContain(
      'Could not start claude: "commons-no-such-adapter" was not found.',
    );
    const loggedOut = await cli([
      "run",
      "claude",
      "--adapter",
      `${process.execPath} -e process.stderr.write("Please_log_in\\n");process.exit(3)`,
      "--prompt",
      "hi",
    ]);
    expect(loggedOut.code).toBe(1);
    expect(loggedOut.stderr).toBe(
      "Could not start claude: the adapter exited with code 3 before the session started.\nThe adapter said:\nPlease_log_in\n",
    );

    const run = await cli(
      [
        "run",
        "fake",
        "--adapter",
        `${process.execPath} ${FAKE_ADAPTER}`,
        "--prompt",
        "Pick an invoice vendor",
      ],
      // The answer to the share digest: 1, share all.
      "1\n",
    );
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("Live view: pair the web app with code");
    expect(run.stdout).toContain("  Memory: Recorded a decision: Use Stripe invoices\n");
    expect(run.stdout).toContain('The "credentials" rule rejected: Edit .env.');
    expect(run.stdout).toContain("decide said ok; permission reject");
    expect(run.stdout).toContain("I learned 0 things, made 1 decision, finished 0 tasks.");

    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp", "--project", String(project), "--agent", "codex"],
        env: { ...process.env, COMMONS_HOME: home.root } as Record<string, string>,
        cwd: APP_DIR,
      }),
    );
    const result = (await client.callTool({ name: "recall", arguments: { query: "stripe" } })) as {
      content: { text: string }[];
    };
    const recalled = JSON.parse(result.content[0]?.text ?? "");
    expect(recalled.decisions.rows).toEqual([
      expect.objectContaining({ choice: "Use Stripe invoices", by: "Ana", current: true }),
    ]);
    await client.close();
  }, 30_000);
});
