// The built CLI end to end, in child processes: `connect` creates a local
// project, `run` starts a stand-in ACP adapter that reaches the project's
// memory through `commons mcp` (which passes through to the `run` process),
// and afterwards a plain `commons mcp` opens the store itself and finds the
// decision. Also: exit codes and messages for bad input, a terminal Ctrl-C
// that cancels the turn through session/cancel, and SIGTERM cleanup.
// Needs the build (`tsc -b`), which `npm run check` runs first.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { delimiter, dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommonsHome } from "./home.js";
import { type ControlRequest, controlRequest } from "./host.js";
import { PACKAGE_VERSION } from "./package-dir.js";
import { isRunning } from "./processes.js";
import { temporaryHome } from "./test-support.js";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(APP_DIR, "src");
const DIST = join(APP_DIR, "dist");
const CLI = join(DIST, "cli.js");
const FAKE_ADAPTER = join(SRC, "acp", "fake-adapter.fixture.mjs");

/** A relay URL nothing listens on. */
const CLOSED_RELAY = "ws://127.0.0.1:9";

let home: CommonsHome;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
});

afterEach(async () => {
  await cleanup();
});

type Result = { code: number | null; stdout: string; stderr: string };

function start(args: string[], env: Record<string, string> = {}): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [CLI, ...args], {
    cwd: APP_DIR,
    // A relay on a closed port, so these tests never reach the hosted one.
    env: { ...process.env, COMMONS_HOME: home.root, COMMONS_RELAY: CLOSED_RELAY, ...env },
    // Its own process group, like a terminal's foreground job, so the test
    // can send SIGINT to the whole group the way Ctrl-C does.
    detached: process.platform !== "win32",
  });
}

function collect(
  child: ChildProcessWithoutNullStreams,
): Promise<Result> & { output: () => Result } {
  const result: Result = { code: null, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => {
    result.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    result.stderr += chunk;
  });
  const done = new Promise<Result>((resolve) =>
    child.on("close", (code) => {
      result.code = code;
      resolve(result);
    }),
  );
  return Object.assign(done, { output: () => result });
}

function cli(args: string[], stdin = ""): Promise<Result> {
  const child = start(args);
  const done = collect(child);
  child.stdin.end(stdin);
  return done;
}

async function until(test: () => boolean, what: string): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 50) {
    if (test()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function connect(): Promise<string> {
  const connected = await cli([
    "connect",
    "--new",
    "Billing rewrite",
    "--goal",
    "Stripe",
    "--as",
    "Ana",
  ]);
  expect(connected.code, connected.stderr).toBe(0);
  expect(connected.stdout).toContain('from the "Feature work" template.');
  const project = /\(([A-Za-z0-9_-]{43})\)/.exec(connected.stdout)?.[1];
  expect(project).toBeDefined();
  return String(project);
}

const FAKE = ["--adapter", `${process.execPath} ${FAKE_ADAPTER}`];

describe("commons CLI", () => {
  it("is built from the current source", () => {
    expect(existsSync(CLI), "run tsc -b first").toBe(true);
    const stale: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          walk(path);
        } else if (
          name.endsWith(".ts") &&
          !name.endsWith(".test.ts") &&
          name !== "test-support.ts"
        ) {
          const built = join(DIST, relative(SRC, path)).replace(/\.ts$/, ".js");
          if (!existsSync(built) || statSync(built).mtimeMs < statSync(path).mtimeMs) {
            stale.push(relative(SRC, path));
          }
        }
      }
    };
    walk(SRC);
    expect(stale, "dist is older than src: run tsc -b").toEqual([]);
  });

  it("explains bad input with a message and an exit code, never a stack", async () => {
    const notSetUp = await cli(["run", "claude"]);
    expect(notSetUp.code).toBe(1);
    expect(notSetUp.stderr).toBe('This device is not set up yet. Run "commons connect" first.\n');

    expect((await cli(["connect", "--goal", "x"])).stderr).toBe(
      "--goal goes with --new, which names the project to create.\n",
    );
    const badTemplate = await cli(["connect", "--new", "Billing", "--template", "nope"]);
    expect(badTemplate.code).toBe(2);
    expect(badTemplate.stderr).toBe("--template must be one of: simple, feature-work, research.\n");
    expect((await cli(["connect", "--template", "simple"])).stderr).toBe(
      "--template goes with --new, which names the project to create.\n",
    );
    const blankName = await cli(["connect", "--new", "   "]);
    expect(blankName.code).toBe(2);
    expect(blankName.stderr).toBe("--new needs a project name.\n");
    expect((await cli(["connect", "--new", "x".repeat(201)])).stderr).toBe(
      "--new can be at most 200 characters.\n",
    );
    const blankAs = await cli(["connect", "--as", ""]);
    expect(blankAs.code).toBe(2);
    expect(blankAs.stderr).toBe("--as: A name must be 1 to 200 characters, not blank.\n");
    // A link that does not parse, a remote ws:// relay, and --wait with --new are
    // wrong command lines, refused before any key is made.
    const badLink = await cli(["connect", "https://commons.example/#join=nope"]);
    expect(badLink.code).toBe(2);
    expect(badLink.stderr).toContain("That is not a Commons invite link.");
    const plainRelay = await cli(["connect", "--new", "x", "--relay", "ws://relay.example"]);
    expect(plainRelay.code).toBe(2);
    expect(plainRelay.stderr).toContain("--relay may use ws:// only for this machine");
    expect((await cli(["connect", "--new", "x", "--wait", "1"])).stderr).toBe(
      "--wait goes with an invite link.\n",
    );
    expect(existsSync(home.keysFile)).toBe(false);
    expect((await cli(["remove"])).code).toBe(2);

    const unknown = await cli(["run", "mistral"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toBe(
      'Commons does not know the agent "mistral". Run commons agents for the list, or pass --adapter with an ACP command.\n',
    );
    expect((await cli(["mcp", "--agent", "bad name"])).code).toBe(2);
    expect((await cli(["--version"])).stdout).toBe(`${PACKAGE_VERSION}\n`);
    const help = await cli(["run", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("commons run <agent>");
  }, 30_000);

  it("connect names the device, and --as renames it in every project", async () => {
    const first = await cli(["connect"]);
    expect(first.stdout).toContain("This device writes as Member");
    expect(first.stdout).toContain('commons connect --as "<your name>"');
    const project = await connect();
    expect((await cli(["connect"])).stdout).toContain(`Billing rewrite (${project})`);
    // --as on an existing identity renames it, here and in the project.
    expect((await cli(["connect", "--as", "Ana Lopez"])).stdout).toContain(
      "This device writes as Ana Lopez",
    );
    const identity = JSON.parse(readFileSync(home.keysFile, "utf8")) as { name: string };
    expect(identity.name).toBe("Ana Lopez");

    const secret = "A".repeat(43);
    const again = await cli(["connect", `https://commons.example/#join=${project}.${secret}`]);
    expect(again.code).toBe(1);
    expect(again.stderr).toBe(`This device is already in project ${project}.\n`);
    // No relay answers, so there is no invite to fetch.
    const unknown = randomBytes(32).toString("base64url");
    const other = await cli(["connect", `https://commons.example/#join=${unknown}.${secret}`]);
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("Could not reach the relay at");
    const badSite = await cli([
      "invite",
      `--project=${project}`,
      "--site",
      "http://commons.example",
    ]);
    expect(badSite.code).toBe(2);
    expect(badSite.stderr).toContain("--site must be an https:// origin");
    // The same value from the environment is named as such.
    const fromEnv = start(["invite", `--project=${project}`], {
      COMMONS_WEB_ORIGIN: "http://commons.example",
    });
    const envSite = collect(fromEnv);
    fromEnv.stdin.end();
    expect((await envSite).stderr).toContain("COMMONS_WEB_ORIGIN must be an https:// origin");
    // `run` checks the live view's sites first: a bad value leaves no socket
    // and no live view behind.
    const badRun = await (async () => {
      const child = start(["run", "fake", ...FAKE, "--prompt", "x"], {
        COMMONS_WEB_ORIGIN: "https://commons.example@evil.example",
      });
      const done = collect(child);
      child.stdin.end();
      return done;
    })();
    expect(badRun.code).toBe(2);
    expect(badRun.stderr).toContain("COMMONS_WEB_ORIGIN must be an https:// origin");
    expect(existsSync(home.socketPath(project))).toBe(false);
    expect(existsSync(home.liveFile)).toBe(false);
    // remove cannot be undone: outside a terminal it needs --yes.
    const unconfirmed = await cli(["remove", "Bo", `--project=${project}`]);
    expect(unconfirmed.code).toBe(2);
    expect(unconfirmed.stderr).toBe("remove cannot be undone: pass --yes to confirm it.\n");
    // --yes gets past the question; with no relay, it stops at the connection.
    const confirmed = await cli(["remove", "Bo", "--yes", `--project=${project}`]);
    expect(confirmed.code).toBe(1);
    expect(confirmed.stderr).toContain("Could not reach the relay");
    // connect - with nothing on stdin says so.
    const noLink = await cli(["connect", "-"]);
    expect(noLink.code).toBe(2);
    expect(noLink.stderr).toBe(
      "No invite link on stdin. Paste the link, or pass it as an argument.\n",
    );
  }, 60_000);

  it("share works with no relay: the writes wait in the outbox", async () => {
    const project = await connect();
    const shared = await cli(["share", `--project=${project}`]);
    expect(shared.code, shared.stderr).toBe(0);
    expect(shared.stdout).toContain("Shared 0 items.");
    expect(shared.stdout).toContain("Not everything reached the relay yet.");
  }, 45_000);

  it.skipIf(process.platform === "win32")(
    "a second session's Share all keeps its writes in the outbox file on a project without sync",
    async () => {
      const project = await connect();
      // A project made without sync: its settings have no sync part.
      const settingsFile = home.projectFile(project);
      const { sync: _sync, ...settings } = JSON.parse(readFileSync(settingsFile, "utf8"));
      writeFileSync(settingsFile, JSON.stringify(settings));
      const bin = join(home.root, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "kiro-cli"),
        `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ADAPTER}" "$@"\n`,
        { mode: 0o755 },
      );
      const path = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
      const first = start(["run", "kiro", "--prompt", "Wait"], {
        ...path,
        FAKE_ADAPTER_MODE: "wait",
      });
      const firstDone = collect(first);
      await until(() => firstDone.output().stdout.includes("turn started"), "the first turn");
      const child = start(["run", "kiro", "--prompt", "Pick an invoice vendor"], path);
      const done = collect(child);
      // The share question lists "Keep on this device" first, so "Share all" is 2.
      child.stdin.end("2\n");
      const second = await done;
      expect(second.code, second.stderr).toBe(0);
      expect(second.stdout).toContain("this session is kiro-2.");
      expect(second.stdout).toContain("2. Share all");
      expect(second.stdout).toContain("Shared with the project.");
      process.kill(-Number(first.pid), "SIGINT");
      first.stdin.end();
      expect((await firstDone).code).toBe(0);
      const outbox = JSON.parse(readFileSync(home.outboxFile(project), "utf8")) as {
        events: string[];
      };
      expect(outbox.events.length).toBeGreaterThan(0);
    },
    60_000,
  );

  it("explains an adapter that cannot start", async () => {
    await connect();
    const missingBinary = await cli([
      "run",
      "claude",
      "--adapter",
      "commons-no-such",
      "--prompt",
      "hi",
    ]);
    expect(missingBinary.code).toBe(1);
    expect(missingBinary.stderr).toBe(
      'Could not start claude: "commons-no-such" was not found. Check the --adapter command.\n',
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
  }, 30_000);

  it("connect, run, and mcp work together", async () => {
    const project = await connect();
    // The answer to the share digest: 2, share all (keeping comes first).
    const run = await cli(["run", "fake", ...FAKE, "--prompt", "Pick an invoice vendor"], "2\n");
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Live view: ws:\/\/127\.0\.0\.1:\d+, pairing code [A-Z2-9]{8}/);
    expect(run.stdout).toContain("  Memory: Recorded a decision: Use Stripe invoices\n");
    expect(run.stdout).toContain('The "credential-files" rule rejected: Edit .env.');
    expect(run.stdout).toContain("decide said ok; permission reject");
    expect(run.stdout).toContain("I made 1 decision. Share it with the project?");

    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp", `--project=${project}`, "--agent", "codex"],
        env: { ...process.env, COMMONS_HOME: home.root, COMMONS_RELAY: CLOSED_RELAY } as Record<
          string,
          string
        >,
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

  it("run --prompt exits 3 when the agent refuses the turn", async () => {
    await connect();
    const child = start(["run", "fake", ...FAKE, "--prompt", "Do something"], {
      FAKE_ADAPTER_MODE: "refuse",
    });
    const done = collect(child);
    child.stdin.end();
    const refused = await done;
    expect(refused.stdout).toContain("Turn ended: refusal");
    expect(refused.code, refused.stderr).toBe(3);
    const help = await cli(["run", "--help"]);
    expect(help.stdout).toContain("it exits 3 when");
    expect((await cli(["--help"])).stdout).toContain(
      "commons run --prompt exits 3 when the agent refuses the turn.",
    );
  }, 30_000);

  it("says how to answer a permission question when input is not a terminal", async () => {
    await connect();
    const child = start(["run", "fake", ...FAKE, "--prompt", "List the files"], {
      FAKE_ADAPTER_MODE: "ask",
    });
    const done = collect(child);
    child.stdin.end();
    const run = await done;
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("permission cancelled");
    const hints = run.stdout
      .split("\n")
      .filter((line) => line.includes("Nobody could answer fake's permission question"));
    expect(hints).toEqual([
      "  Nobody could answer fake's permission question: input is not a terminal. Run commons run in a terminal to answer, or allow the tool in fake's own settings.",
    ]);
  }, 30_000);

  it("mcp and connect folder exit 0 when the relay never answers", async () => {
    // A relay that takes the TCP connection and never answers the WebSocket
    // handshake, so sync is still connecting when the command ends.
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const relay = `ws://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    const run = (args: string[], stdin = "") => {
      const child = start(args, { COMMONS_RELAY: relay });
      const done = collect(child);
      child.stdin.end(stdin);
      return done;
    };
    try {
      const created = await run(["connect", "--new", "Billing", "--as", "Ana"]);
      expect(created.code, created.stderr).toBe(0);
      const initialize = `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "x", version: "0" },
        },
      })}\n`;
      const mcp = await run(["mcp"], initialize);
      expect(mcp.stderr).not.toContain("WebSocket was closed");
      expect(mcp.code, mcp.stderr).toBe(0);
      const notes = join(home.root, "notes");
      mkdirSync(notes);
      writeFileSync(join(notes, "a.md"), "# A\n");
      writeFileSync(join(notes, "b.md"), "# B\n");
      for (const pass of ["first", "unchanged"]) {
        const folder = await run(["connect", "folder", notes, "--yes"]);
        expect(folder.stderr, pass).not.toContain("WebSocket was closed");
        expect(folder.code, `${pass}: ${folder.stderr}`).toBe(0);
      }
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => silent.close(resolve));
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "commons agents lists every known agent and whether it is installed",
    async () => {
      const bin = join(home.root, "agents-bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "kiro-cli"), "#!/bin/sh\n", { mode: 0o755 });
      const child = start(["agents"], { PATH: bin, COMMONS_ACP_GOOSE: "my-goose acp" });
      const done = collect(child);
      child.stdin.end();
      const listed = await done;
      expect(listed.code, listed.stderr).toBe(0);
      const line = (name: string) =>
        listed.stdout.split("\n").find((text) => text.trimStart().startsWith(`${name} `)) ?? "";
      expect(line("kiro")).toContain(`installed: ${join(bin, "kiro-cli")} acp --agent-engine v2`);
      expect(line("qwen")).toContain("not installed: qwen is not on PATH. Install Qwen Code");
      expect(line("goose")).toContain("runs my-goose acp (from COMMONS_ACP_GOOSE)");
      expect(line("claude")).toContain("adapter installs on the first run");
      // A missing agent's hint names the exact install command, where there is one.
      expect(line("gemini")).toContain("npm install -g @google/gemini-cli");
      expect(line("opencode")).toContain("npm install -g opencode-ai");
      expect(line("vibe")).toContain("uv tool install mistral-vibe");
      expect(line("copilot")).toContain("Copilot");
    },
  );

  it.skipIf(process.platform === "win32")(
    "two Kiro sessions and a Gemini share one project, each under its own name",
    async () => {
      const project = await connect();
      // Stand-ins named kiro-cli and gemini on PATH, which is how Commons finds
      // the real ones (Gemini is not installed on this machine).
      const bin = join(home.root, "bin");
      mkdirSync(bin);
      for (const name of ["kiro-cli", "gemini"]) {
        writeFileSync(
          join(bin, name),
          `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ADAPTER}" "$@"\n`,
          { mode: 0o755 },
        );
      }
      const path = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
      // The first Kiro holds the project and waits in its turn.
      const first = start(["run", "kiro", "--prompt", "Wait"], {
        ...path,
        FAKE_ADAPTER_MODE: "wait",
      });
      const firstDone = collect(first);
      await until(() => firstDone.output().stdout.includes("turn started"), "the first turn");
      // A share with ids that are not a list of strings is refused, never read as "share everything".
      for (const ids of [null, "all", [1]]) {
        expect(
          await controlRequest(home, project, { op: "share", ids } as unknown as ControlRequest),
        ).toEqual({ ok: false, error: "Not a control request." });
      }
      // The second Kiro and a Gemini reach the project through it, and each records a decision.
      const runAlongside = async (agent: string) => {
        const child = start(["run", agent, "--prompt", "Pick an invoice vendor"], path);
        const done = collect(child);
        child.stdin.end("1\n");
        return done;
      };
      const second = await runAlongside("kiro");
      expect(second.code, second.stderr).toBe(0);
      expect(second.stdout).toContain("this session is kiro-2.");
      expect(second.stdout).toContain("  Memory: Recorded a decision: Use Stripe invoices\n");
      const gemini = await runAlongside("gemini");
      expect(gemini.code, gemini.stderr).toBe(0);
      expect(gemini.stdout).toContain("this session is gemini.");
      process.kill(-Number(first.pid), "SIGINT");
      first.stdin.end();
      expect((await firstDone).code).toBe(0);

      const client = new Client({ name: "test", version: "0.0.0" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [CLI, "mcp", `--project=${project}`, "--agent", "codex"],
          env: { ...process.env, COMMONS_HOME: home.root, COMMONS_RELAY: CLOSED_RELAY } as Record<
            string,
            string
          >,
          cwd: APP_DIR,
        }),
      );
      const result = (await client.callTool({
        name: "timeline",
        arguments: { since: "1970-01-01T00:00:00Z" },
      })) as { content: { text: string }[] };
      const rows = JSON.parse(result.content[0]?.text ?? "").rows as {
        kind: string;
        agent?: string;
      }[];
      expect(
        rows
          .filter((row) => row.kind === "DecisionMade")
          .map((row) => row.agent)
          .sort(),
      ).toEqual(["gemini", "kiro-2"]);
      await client.close();
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "a terminal Ctrl-C cancels the turn through session/cancel, and the adapter keeps running",
    async () => {
      await connect();
      const pidFile = join(home.root, "adapter.pid");
      const child = start(["run", "fake", ...FAKE, "--prompt", "Wait"], {
        FAKE_ADAPTER_MODE: "wait",
        FAKE_ADAPTER_PIDFILE: pidFile,
      });
      const done = collect(child);
      await until(() => done.output().stdout.includes("turn started"), "the turn to start");
      // Ctrl-C goes to the terminal's whole foreground group.
      process.kill(-Number(child.pid), "SIGINT");
      child.stdin.end();
      const result = await done;
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("Stopping the turn.");
      expect(result.stdout).toContain("  Turn ended: cancelled\n");
      // The adapter is in its own group, so the terminal's SIGINT never reached it.
      expect(existsSync(`${pidFile}.sigint`)).toBe(false);
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "a Ctrl-C before the session starts still cleans up and stops the adapter",
    async () => {
      const project = await connect();
      const pidFile = join(home.root, "adapter.pid");
      const child = start(["run", "fake", ...FAKE, "--prompt", "Wait"], {
        FAKE_ADAPTER_MODE: "hang",
        FAKE_ADAPTER_PIDFILE: pidFile,
      });
      const done = collect(child);
      await until(
        () => existsSync(pidFile) && existsSync(home.socketTokenFile(project)),
        "startup",
      );
      const adapterPid = Number(readFileSync(pidFile, "utf8"));
      process.kill(-Number(child.pid), "SIGINT");
      const result = await done;
      expect(result.code).toBe(130);
      expect(isRunning(adapterPid)).toBe(false);
      expect(existsSync(home.socketTokenFile(project))).toBe(false);
      expect(existsSync(home.socketPath(project))).toBe(false);
      const live = JSON.parse(readFileSync(home.liveFile, "utf8")) as { sessions: unknown[] };
      expect(live.sessions).toEqual([]);
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "SIGTERM stops the adapter and everything it started, and removes the socket, token, and live view entry",
    async () => {
      const project = await connect();
      const pidFile = join(home.root, "adapter.pid");
      const child = start(["run", "fake", ...FAKE, "--prompt", "Wait"], {
        FAKE_ADAPTER_MODE: "wait",
        FAKE_ADAPTER_PIDFILE: pidFile,
        FAKE_ADAPTER_STUBBORN_CHILD: "1",
      });
      const done = collect(child);
      await until(() => done.output().stdout.includes("turn started"), "the turn to start");
      expect(existsSync(home.socketTokenFile(project))).toBe(true);
      const adapterPid = Number(readFileSync(pidFile, "utf8"));
      // A process the adapter started that ignores SIGTERM.
      const stubbornPid = Number(readFileSync(`${pidFile}.child`, "utf8"));
      child.kill("SIGTERM");
      const result = await done;
      expect(result.code, result.stderr).toBe(143);
      expect(isRunning(adapterPid), "adapter running").toBe(false);
      // Killed with the group after the grace period. A zombie counts as gone once reaped by init.
      await until(() => !isRunning(stubbornPid), "the stubborn child to end");
      expect(existsSync(home.socketTokenFile(project)), "token file").toBe(false);
      expect(existsSync(home.socketPath(project)), "socket").toBe(false);
      const live = JSON.parse(readFileSync(home.liveFile, "utf8")) as { sessions: unknown[] };
      expect(live.sessions).toEqual([]);
    },
    30_000,
  );
});
