// The built CLI, two COMMONS_HOME folders, and a local relay: `connect --new`,
// `commons sync` holding the project, `commons invite` through it,
// `connect -` joining later (no admin online at first), `commons status`,
// writes from MCP agents on both sides shared with `commons share`, a restart
// of one side, the relay going down while both write, coming back on the same
// port with its data, and the two stores matching once both are stopped.
// Needs the build (`tsc -b`), which `npm run check` runs first.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type RunningRelay, startRelay } from "@commons/relay";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import type { CommonsHome } from "../home.js";
import { KeyFileIdentityStore } from "../identity.js";
import { openProject } from "../open-project.js";
import { loadProjectSettings } from "../project.js";
import { temporaryHome } from "../test-support.js";
import { RECONNECT_MAX_ENV, RELAY_ENV } from "./service.js";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = join(APP_DIR, "dist", "cli.js");

const cleanups: (() => Promise<void>)[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

type Result = { code: number | null; stdout: string; stderr: string };

function env(home: CommonsHome): Record<string, string> {
  const inherited = { ...(process.env as Record<string, string>) };
  // A relay named in the developer's shell must never reach this test.
  delete inherited[RELAY_ENV];
  return { ...inherited, COMMONS_HOME: home.root, [RECONNECT_MAX_ENV]: "300" };
}

function cli(home: CommonsHome, args: string[], input = ""): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: APP_DIR, env: env(home) });
    const result: Result = { code: null, stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => {
      result.stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      result.stderr += chunk;
    });
    child.stdin.end(input);
    child.on("close", (code) => {
      result.code = code;
      resolve(result);
    });
  });
}

// `commons sync` in the background, resolved once it says it is syncing.
async function startSync(
  home: CommonsHome,
  project: string,
): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn(process.execPath, [CLI, "sync", `--project=${project}`], {
    cwd: APP_DIR,
    env: env(home),
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("Syncing")) {
        resolve();
      }
    });
    child.on("close", (code) => reject(new Error(`commons sync exited with ${code}`)));
  });
  return child;
}

async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  const closed = new Promise((resolve) => child.on("close", resolve));
  child.kill("SIGINT");
  await closed;
}

async function agent(home: CommonsHome, project: string, name: string): Promise<Client> {
  const client = new Client({ name, version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "mcp", `--project=${project}`, `--agent=${name}`],
      env: env(home),
      cwd: APP_DIR,
    }),
  );
  return client;
}

async function decide(client: Client, choice: string): Promise<void> {
  const result = (await client.callTool({
    name: "decide",
    arguments: { choice, reason: "test" },
  })) as { isError?: boolean; content: { text: string }[] };
  expect(result.isError, result.content[0]?.text).not.toBe(true);
}

async function until(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function newHome(): Promise<CommonsHome> {
  const made = await temporaryHome();
  cleanups.push(made.cleanup);
  return made.home;
}

describe("commons sync between two homes", () => {
  it("connect, invite, join, status, write, survive the relay going down, and match", async () => {
    const relayData = await mkdtemp(join(tmpdir(), "commons-relay-"));
    let relay: RunningRelay = await startRelay({ port: 0, dataDir: relayData });
    const port = relay.port;
    const ana = await newHome();
    const bo = await newHome();

    const created = await cli(ana, [
      "connect",
      "--new",
      "Billing rewrite",
      "--as",
      "Ana",
      `--relay=${relay.url}`,
    ]);
    expect(created.code, created.stderr).toBe(0);
    const project = /\(([A-Za-z0-9_-]{43})\)/.exec(created.stdout)?.[1] as string;
    expect(project).toBeDefined();
    let anaSync = await startSync(ana, project);

    // The invite goes through the running `commons sync`, which lets Bo in.
    const invite = await cli(ana, ["invite", `--project=${project}`]);
    expect(invite.code, invite.stderr).toBe(0);
    const link = /(https:\/\/commons-memory\.pages\.dev\/app\/#join=\S+)/.exec(
      invite.stdout,
    )?.[1] as string;
    expect(link).toBeDefined();
    // Ana's process stops before Bo joins, so `connect` gives up waiting at once,
    // and the join finishes later, once both run again.
    await stop(anaSync);
    // The invite says how to join: the link on stdin, and this project's relay.
    expect(invite.stdout).toContain(`commons connect - --relay=${relay.url}`);
    const joined = await cli(
      bo,
      ["connect", "-", "--as", "Bo", `--relay=${relay.url}`, "--wait=0"],
      `${link}\n`,
    );
    expect(joined.code, joined.stdout).toBe(1);
    expect(await new KeyFileIdentityStore(bo).loadInviteKey(project)).toBeDefined();

    const notRunning = await cli(bo, ["status"]);
    expect(notRunning.stdout).toContain("Sync: not running.");
    anaSync = await startSync(ana, project);
    let boSync = await startSync(bo, project);
    await until(
      async () => (await cli(bo, ["status"])).stdout.includes("Sync: live"),
      "bo's status to say live",
    );
    expect((await cli(bo, ["status"])).stdout).toContain("Members' devices: 2");
    expect(await new KeyFileIdentityStore(bo).loadInviteKey(project)).toBeUndefined();
    const status = (await cli(ana, ["status", `--project=${project}`])).stdout;
    expect(status).toContain("Members' devices: 2, and this device is an admin");
    expect(status).toMatch(/Last in sync: \d+ s ago/);

    // Agents on both sides write through `commons mcp`, which passes through each `commons sync`.
    const anaAgent = await agent(ana, project, "claude");
    let boAgent = await agent(bo, project, "codex");
    await decide(anaAgent, "Use Stripe invoices");
    await decide(boAgent, "Round tax per line");
    // What agents write waits on the device until the person shares it.
    await until(
      async () =>
        (await cli(bo, ["status"])).stdout.includes(
          "Not shared yet: 1 agent write (commons share sends them; private facts stay on this device and are not counted)",
        ),
      "bo's agent write to wait unshared",
    );
    for (const home of [ana, bo]) {
      const shared = await cli(home, ["share", `--project=${project}`]);
      expect(shared.code, shared.stderr).toBe(0);
      expect(shared.stdout).toContain("Shared 1 item.");
    }

    // Ana rotates the key through her running `commons sync`; Bo gets the new key.
    const rotated = await cli(ana, ["rotate", `--project=${project}`]);
    expect(rotated.code, rotated.stderr).toBe(0);
    expect(rotated.stdout).toContain("to epoch 1, sealed to 2 devices");
    await until(
      async () => (await cli(bo, ["status"])).stdout.includes("Key epoch: 1"),
      "bo to get the new key",
    );

    // Bo's process restarts. It rebuilds who may sign from its stored
    // envelopes, so Ana's device still takes Bo's next write.
    await boAgent.close();
    await stop(boSync);
    boSync = await startSync(bo, project);
    boAgent = await agent(bo, project, "codex");

    // The relay goes down; both write; it comes back on the same port with its data.
    await relay.close();
    await decide(anaAgent, "Ship in January");
    await decide(boAgent, "Keep PDFs for a month");
    for (const home of [ana, bo]) {
      expect((await cli(home, ["share", `--project=${project}`])).code).toBe(0);
    }
    await until(
      async () => (await cli(bo, ["status"])).stdout.includes("Waiting to send: 1 change"),
      "bo's write to wait",
    );
    relay = await startRelay({ port, dataDir: relayData });
    await until(async () => {
      const [a, b] = await Promise.all([cli(ana, ["status"]), cli(bo, ["status"])]);
      return [a, b].every(
        (result) =>
          result.stdout.includes("Sync: live") && result.stdout.includes("Waiting to send: 0"),
      );
    }, "both to send everything");
    // Wait until each side holds the other's last write.
    for (const [client, choice] of [
      [anaAgent, "Keep PDFs for a month"],
      [boAgent, "Ship in January"],
    ] as const) {
      await until(async () => {
        const result = (await client.callTool({
          name: "recall",
          arguments: { query: choice },
        })) as { content: { text: string }[] };
        return result.content[0]?.text.includes(choice) ?? false;
      }, `"${choice}" on the other side`);
    }
    await anaAgent.close();
    await boAgent.close();
    await stop(anaSync);
    await stop(boSync);
    await relay.close();

    // Opened again from disk, the two stores hold the same graph.
    const dumps: string[] = [];
    for (const home of [ana, bo]) {
      const identity = await new KeyFileIdentityStore(home).load();
      const settings = await loadProjectSettings(home, project);
      const opened = await openProject({
        home,
        settings,
        identity: identity as NonNullable<typeof identity>,
        sync: false,
      });
      dumps.push(await opened.projector.dump());
    }
    expect(dumps[0]).toBe(dumps[1]);
    const graph = JSON.parse(dumps[0] as string) as {
      nodes: { properties: { choice?: string } }[];
    };
    expect(
      graph.nodes
        .map((node) => node.properties.choice)
        .filter((choice) => choice !== undefined)
        .sort(),
    ).toEqual([
      "Keep PDFs for a month",
      "Round tax per line",
      "Ship in January",
      "Use Stripe invoices",
    ]);
  }, 120_000);
});
