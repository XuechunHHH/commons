// Shared setup on this device (LLD-13): skills as MCP prompts and resources
// and in brief, propose_skill as a private proposal, the shared servers
// `commons run` passes (approved versions only, env values from the
// environment), approvals in a 0600 file, and the commands that need a
// person at a terminal.

import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { agent as agentApp, methods, type NewSessionRequest } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QuestionBroker } from "./acp/questions.js";
import { AgentSession } from "./acp/session.js";
import { shareSetupOptions } from "./cli.js";
import { UsageError } from "./commands.js";
import { type CommonsHome, PRIVATE_FILE_MODE } from "./home.js";
import { StoreHost } from "./host.js";
import { KeyFileIdentityStore } from "./identity.js";
import { createMcpServer } from "./mcp.js";
import type { OpenProject } from "./open-project.js";
import { createProjectSettings } from "./project.js";
import {
  approvalState,
  approveServer,
  localSetupStore,
  planSharedServers,
  readApprovals,
  revokeServer,
  type SetupStore,
  SetupStoreError,
} from "./setup.js";
import { setupCommand, shareSetupCommand } from "./setup-command.js";
import { openTestProject, TEST_PROJECT_ID, temporaryHome } from "./test-support.js";

const NOTES = {
  name: "release-notes",
  description: "Write release notes from merged PRs",
  body: "# Release notes\n\nList each merged PR in one line.\n",
};

const LINEAR = {
  name: "linear",
  description: "Linear issues",
  transport: { type: "stdio" as const, command: "npx", args: ["-y", "linear-mcp"] },
  env: ["LINEAR_API_KEY"],
};

let home: CommonsHome;
let cleanup: () => Promise<void>;
let project: OpenProject;
let store: SetupStore;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
  project = await openTestProject({ home });
  store = localSetupStore(project);
});

afterEach(async () => {
  await cleanup();
});

async function connect(agent = "claude"): Promise<Client> {
  const server = createMcpServer(project.memory, { agent });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

function text(result: unknown): string {
  return ((result as { content: { text: string }[] }).content ?? [])
    .map((part) => part.text)
    .join("");
}

describe("skills over MCP", () => {
  it("serves a shared skill as a prompt and a resource, and brief lists it", async () => {
    const client = await connect();
    // Shared after the agent connected: the next list has it.
    await store.shareSkill(NOTES);
    const prompts = await client.listPrompts();
    expect(prompts.prompts).toEqual([
      { name: "skill:release-notes", title: "release-notes", description: NOTES.description },
    ]);
    const prompt = await client.getPrompt({ name: "skill:release-notes" });
    expect(prompt.messages).toEqual([
      { role: "user", content: { type: "text", text: NOTES.body } },
    ]);
    await expect(client.getPrompt({ name: "skill:nope" })).rejects.toThrow(/No shared skill/);
    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toContain(
      "commons://skills/release-notes",
    );
    const read = await client.readResource({ uri: "commons://skills/release-notes" });
    expect(read.contents).toEqual([
      { uri: "commons://skills/release-notes", mimeType: "text/markdown", text: NOTES.body },
    ]);
    const brief = JSON.parse(text(await client.callTool({ name: "brief", arguments: {} })));
    expect(brief.skills).toEqual([{ name: NOTES.name, description: NOTES.description }]);
  });

  it("propose_skill keeps a private proposal on this device and shares nothing", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "propose_skill", arguments: NOTES });
    const proposed = JSON.parse(text(result));
    expect(proposed.needs).toBe(`a person to share it: commons share skill ${proposed.id}`);
    expect(await project.projector.sharedSkills()).toEqual([]);
    const view = await store.view();
    expect(view.proposals).toEqual([{ id: proposed.id, agent: "claude", skill: NOTES }]);
    const fact = (await project.projector.facts()).find((item) => item.id === proposed.id);
    expect(fact?.scope).toBe("private");
    // Once a person shares it, it is no longer waiting.
    await store.shareSkill(view.proposals[0]?.skill ?? NOTES);
    expect((await store.view()).proposals).toEqual([]);
  });

  it("refuses an agent's share, and a proposed secret", async () => {
    await expect(project.writer.write("SkillShared", NOTES, "claude")).rejects.toThrow(
      /a person shares or removes setup/,
    );
    const client = await connect();
    const result = await client.callTool({
      name: "propose_skill",
      arguments: { ...NOTES, body: `Use ghp_${"a".repeat(36)}` },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("GitHub token");
  });
});

describe("sharing", () => {
  it("scrubs a skill's secrets, and replaces the earlier version of a name", async () => {
    const first = await store.shareSkill(NOTES);
    const second = await store.shareSkill({ ...NOTES, body: `Token ghp_${"b".repeat(36)} here` });
    expect(second.removed).toBe(1);
    const [skill] = await project.projector.sharedSkills();
    expect(skill?.id).toBe(second.id);
    expect(skill?.replaces).toBe(first.id);
    expect(skill?.body).not.toContain("ghp_");
  });

  it("refuses a server config whose argument looks like a token, and never stores env values", async () => {
    await expect(
      store.shareMcpServer({
        ...LINEAR,
        transport: { ...LINEAR.transport, args: ["--token", "lin_api_123"] },
      }),
    ).rejects.toThrow(SetupStoreError);
    process.env.COMMONS_TEST_SECRET_VALUE = "lin_api_very_secret_value";
    await store.shareMcpServer({ ...LINEAR, env: ["COMMONS_TEST_SECRET_VALUE"] });
    const rows = await project.store.run("MATCH (e:Event) RETURN e.json AS json");
    expect(JSON.stringify(rows)).toContain("COMMONS_TEST_SECRET_VALUE");
    expect(JSON.stringify(rows)).not.toContain("lin_api_very_secret_value");
    delete process.env.COMMONS_TEST_SECRET_VALUE;
  });
});

describe("approvals and commons run", () => {
  it("passes only approved versions, with env values from the environment", async () => {
    await store.shareMcpServer(LINEAR);
    await store.shareMcpServer({
      name: "docs",
      description: "Docs search",
      transport: { type: "http", url: "https://mcp.example.com/docs" },
      env: [],
    });
    const env = { LINEAR_API_KEY: "lin_value_from_env" };
    const servers = (await store.view()).servers;
    // Nothing approved: nothing passed.
    expect(planSharedServers(servers, [], env)).toEqual([
      { name: "docs", line: "skipped docs: run `commons setup approve docs`" },
      { name: "linear", line: "skipped linear: run `commons setup approve linear`" },
    ]);
    const linear = servers.find((server) => server.name === "linear");
    if (linear === undefined) {
      throw new Error("no linear server");
    }
    await approveServer(home, TEST_PROJECT_ID, linear);
    const approvals = await readApprovals(home, TEST_PROJECT_ID);
    expect(approvals.map((item) => [item.name, item.version])).toEqual([["linear", linear.id]]);
    expect((await stat(home.setupFile(TEST_PROJECT_ID))).mode & 0o777).toBe(PRIVATE_FILE_MODE);
    expect(planSharedServers(servers, approvals, env)[1]).toEqual({
      name: "linear",
      server: {
        name: "linear",
        command: "npx",
        args: ["-y", "linear-mcp"],
        env: [{ name: "LINEAR_API_KEY", value: "lin_value_from_env" }],
      },
      line: "using linear (approved)",
    });
    expect(planSharedServers(servers, approvals, {})[1]?.line).toBe(
      "skipped linear: set LINEAR_API_KEY first",
    );
    // A changed config needs approval again.
    await store.shareMcpServer({ ...LINEAR, transport: { ...LINEAR.transport, args: ["other"] } });
    const changed = (await store.view()).servers;
    const next = changed.find((server) => server.name === "linear");
    expect(next && approvalState(next, approvals)).toBe("changed");
    expect(planSharedServers(changed, approvals, env)[1]).toEqual({
      name: "linear",
      line: "skipped linear: its config changed since you approved it. Run `commons setup approve linear`",
    });
    expect(await revokeServer(home, TEST_PROJECT_ID, "linear")).toBe(true);
    expect(await readApprovals(home, TEST_PROJECT_ID)).toEqual([]);
  });

  it("never passes a server that asks for a token Commons keeps from agents", async () => {
    await store.shareMcpServer({ ...LINEAR, env: ["GITHUB_WRITE_TOKEN"] });
    const [server] = (await store.view()).servers;
    if (server === undefined) {
      throw new Error("no server");
    }
    await approveServer(home, TEST_PROJECT_ID, server);
    expect(
      planSharedServers([server], await readApprovals(home, TEST_PROJECT_ID), {
        GITHUB_WRITE_TOKEN: "x",
      }),
    ).toEqual([
      {
        name: "linear",
        line: "skipped linear: it asks for GITHUB_WRITE_TOKEN, which Commons keeps from agents",
      },
    ]);
  });

  it("puts approved servers in session/new next to Commons' own, and leaves out http for an agent without it", async () => {
    let sessionNew: NewSessionRequest | undefined;
    const fake = agentApp({ name: "fake" })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: false, sse: false } },
      }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        sessionNew = params;
        return { sessionId: "session-1" };
      });
    const commons = { name: "commons", command: "/usr/bin/node", args: ["cli.js", "mcp"], env: [] };
    const linear = { name: "linear", command: "npx", args: ["linear-mcp"], env: [] };
    const session = await AgentSession.start({
      agent: "claude",
      memory: project.memory,
      questions: new QuestionBroker(),
      cwd: "/repo",
      mcpServer: commons,
      sharedMcpServers: [
        linear,
        { type: "http", name: "docs", url: "https://mcp.example.com/docs", headers: [] },
      ],
      outbox: { add: async () => undefined },
      target: fake,
    });
    expect(sessionNew?.mcpServers).toEqual([commons, linear]);
    expect(session.unsupportedServers).toEqual(["docs"]);
    session.close();
  });
});

describe("the commands", () => {
  const io = (stdin = new PassThrough()) => ({
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });

  it("refuse share skill and setup approve outside a terminal", async () => {
    await expect(
      shareSetupCommand(home, { what: "skill", source: "SKILL.md" }, io()),
    ).rejects.toThrow(UsageError);
    await expect(setupCommand(home, { action: "approve", name: "linear" }, io())).rejects.toThrow(
      UsageError,
    );
  });

  it("parse share mcp: options before --, the command and its args after", () => {
    expect(
      shareSetupOptions("mcp", [
        "linear",
        "--env",
        "LINEAR_API_KEY",
        "--",
        "npx",
        "-y",
        "linear-mcp",
        "--env",
        "x",
      ]),
    ).toEqual({
      what: "mcp",
      server: {
        name: "linear",
        description: "The linear MCP server, run as npx",
        transport: { type: "stdio", command: "npx", args: ["-y", "linear-mcp", "--env", "x"] },
        env: ["LINEAR_API_KEY"],
      },
    });
    expect(
      shareSetupOptions("mcp", ["docs", "--url", "https://mcp.example.com/docs"]),
    ).toMatchObject({
      server: { transport: { type: "http", url: "https://mcp.example.com/docs" }, env: [] },
    });
    expect(() => shareSetupOptions("mcp", ["docs"])).toThrow(UsageError);
    expect(() =>
      shareSetupOptions("mcp", [
        "docs",
        "--url",
        "https://x.example.com",
        "--env",
        "A",
        "--",
        "npx",
      ]),
    ).toThrow(UsageError);
    expect(shareSetupOptions("skill", ["SKILL.md"])).toEqual({ what: "skill", source: "SKILL.md" });
  });
});

const P = "local-setup";

describe("the commands on a project of this device", () => {
  // A terminal's stdin with the person's answer typed in, and what was printed.
  const terminal = (answer = "") => {
    const io = {
      stdin: Object.assign(Readable.from([answer]), { isTTY: true }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    };
    let printed = "";
    io.stdout.on("data", (chunk) => {
      printed += chunk;
    });
    return { io, printed: () => printed };
  };

  // The store stays open in this process once a command opens it, so a
  // host holds it, as a running \`commons run\` would, and each command
  // reaches it through the local socket: the path a person takes while an
  // agent runs.
  let host: StoreHost;

  beforeEach(async () => {
    const identity = await new KeyFileIdentityStore(home).loadOrCreate("Ana");
    const settings = await createProjectSettings(home, {
      id: P,
      name: "Local setup",
      goal: "Share skills",
      creator: identity.memberId,
    });
    host = await StoreHost.start({ home, settings, identity });
    await host.memory.addMember("Ana");
  });

  afterEach(async () => {
    await host.close();
  });

  it("share mcp, setup lists it, approve on a typed yes, and revoke", async () => {
    const shared = terminal();
    expect(
      await shareSetupCommand(home, { what: "mcp", server: LINEAR, project: P }, shared.io),
    ).toBe(0);
    expect(shared.printed()).toContain("Shared the MCP server linear.");
    const listed = terminal();
    expect(await setupCommand(home, { action: "list", project: P }, listed.io)).toBe(0);
    expect(listed.printed()).toContain(
      "linear: npx -y linear-mcp (needs LINEAR_API_KEY), not approved: commons setup approve linear",
    );
    const declined = terminal("no\n");
    expect(
      await setupCommand(home, { action: "approve", name: "linear", project: P }, declined.io),
    ).toBe(1);
    expect(declined.printed()).toContain("Runs: npx -y linear-mcp");
    expect(declined.printed()).toContain(
      "Environment variables it gets from yours: LINEAR_API_KEY",
    );
    expect(await readApprovals(home, P)).toEqual([]);
    const approved = terminal("yes\n");
    expect(
      await setupCommand(home, { action: "approve", name: "linear", project: P }, approved.io),
    ).toBe(0);
    expect((await readApprovals(home, P)).map((item) => item.name)).toEqual(["linear"]);
    const again = terminal();
    await setupCommand(home, { action: "list", project: P }, again.io);
    expect(again.printed()).toContain("approved on this device");
    const revoked = terminal();
    expect(
      await setupCommand(home, { action: "revoke", name: "linear", project: P }, revoked.io),
    ).toBe(0);
    expect(revoked.printed()).toContain("Revoked linear on this device.");
    expect(await readApprovals(home, P)).toEqual([]);
  });

  it("share skill shows the skill and shares it on a typed yes", async () => {
    const path = join(home.root, "SKILL.md");
    await writeFile(
      path,
      `---\nname: ${NOTES.name}\ndescription: ${NOTES.description}\n---\n\n${NOTES.body}`,
    );
    const declined = terminal("no\n");
    expect(
      await shareSetupCommand(home, { what: "skill", source: path, project: P }, declined.io),
    ).toBe(1);
    expect(declined.printed()).toContain("List each merged PR in one line.");
    const shared = terminal("yes\n");
    expect(
      await shareSetupCommand(home, { what: "skill", source: path, project: P }, shared.io),
    ).toBe(0);
    expect(shared.printed()).toContain("as the MCP prompt skill:release-notes");
    const listed = terminal();
    await setupCommand(home, { action: "list", project: P }, listed.io);
    expect(listed.printed()).toContain(`release-notes: ${NOTES.description} (shared by Ana`);
  });
});
