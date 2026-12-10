// Proposed updates on this device (LLD-12): the `propose_update` MCP tool,
// the write tokens kept out of the agent's environment, the senders against
// a fake GitHub API on 127.0.0.1 (exact requests, the token only there, one
// send per proposal, crash recovery by the marker), the per-device limit,
// and `commons updates` approving only at a terminal.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { githubProposalMarker } from "@commons/core/sources";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkedWriteTokens, UsageError } from "./commands.js";
import type { CommonsHome } from "./home.js";
import { createMcpServer } from "./mcp.js";
import type { OpenProject } from "./open-project.js";
import { openTestProject, TEST_PROJECT_ID, temporaryHome } from "./test-support.js";
import {
  GITHUB_TEST_API_ENV,
  localUpdateStore,
  SendLimit,
  sendApprovedUpdates,
  takeWriteTokens,
  UPDATE_TOKEN_ENV,
  UpdateClaims,
  UpdateError,
  updateApiOrigin,
} from "./updates.js";
import { updatesCommand } from "./updates-command.js";

const REPO = "example-org/billing";
const ISSUE = `${REPO}#9`;
const ISSUE_PATH = `/repos/${REPO}/issues/9`;
const BASE = "2026-12-03T10:00:00.000Z";
const WRITE_TOKEN = `github_pat_11FAKE0123456789_${"w".repeat(59)}`;
const READ_TOKEN = `github_pat_11FAKE0123456789_${"r".repeat(59)}`;

let home: CommonsHome;
let cleanup: () => Promise<void>;
let project: OpenProject;
const servers: Server[] = [];

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
  project = await openTestProject({ home });
  await project.writer.write("SourceItemSeen", {
    system: "github",
    externalId: ISSUE,
    type: "issue",
    url: `https://github.com/${REPO}/issues/9`,
    title: "Round VAT on the invoice total",
    status: "open",
    state: "open",
    updatedAt: BASE,
    via: "daemon",
  });
  await project.writer.write("SourceItemSeen", {
    system: "github",
    externalId: `${REPO}#10`,
    type: "pull",
    url: `https://github.com/${REPO}/pull/10`,
    title: "A pull request",
    status: "open",
    state: "open",
    updatedAt: BASE,
    via: "daemon",
  });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await cleanup();
});

type Seen = { method: string; path: string; body: unknown; authorization: string | undefined };

async function fakeGitHub(routes: Record<string, { status?: number; body?: unknown }>) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      const path = request.url ?? "";
      seen.push({
        method: request.method ?? "",
        path,
        body: text === "" ? undefined : JSON.parse(text),
        authorization: request.headers.authorization,
      });
      const route = routes[`${request.method} ${path.split("?")[0]}`] ?? { status: 404, body: {} };
      response.writeHead(route.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(route.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const SEND_ROUTES = {
  [`GET ${ISSUE_PATH}`]: { body: { state: "open", updated_at: BASE } },
  [`GET ${ISSUE_PATH}/comments`]: { body: [] },
  [`POST ${ISSUE_PATH}/comments`]: {
    status: 201,
    body: { html_url: `https://github.com/${REPO}/issues/9#issuecomment-1` },
  },
  [`PATCH ${ISSUE_PATH}`]: { body: { state: "closed" } },
};

async function propose(approve = true): Promise<string> {
  const written = await project.memory.proposeUpdate("claude", {
    target: `github:${ISSUE}`,
    change: [
      { op: "set-state", to: "closed" },
      { op: "comment", text: "Done in Commons." },
    ],
    reason: "The task is done",
  });
  if (approve) {
    await localUpdateStore(project).decide(written.id, "approved");
  }
  return written.id;
}

function send(origin: string, tokens = { github: WRITE_TOKEN }) {
  return sendApprovedUpdates({
    home,
    projectId: TEST_PROJECT_ID,
    store: localUpdateStore(project),
    tokens,
    env: { [GITHUB_TEST_API_ENV]: origin },
  });
}

describe("the propose_update tool", () => {
  async function client() {
    const server = createMcpServer(project.memory, { agent: "claude" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const next = new Client({ name: "test", version: "0.0.0" });
    await next.connect(clientSide);
    return next;
  }
  const text = (result: unknown) =>
    (result as { content: { text: string }[] }).content.map((part) => part.text).join("");

  it("says a person approves every update, writes a proposal, and refuses a PR close", async () => {
    const mcp = await client();
    const tool = (await mcp.listTools()).tools.find((item) => item.name === "propose_update");
    expect(tool?.description).toContain("A person must approve every update");
    const made = await mcp.callTool({
      name: "propose_update",
      arguments: {
        target: `github:${ISSUE}`,
        change: [{ op: "set-state", to: "closed" }],
        reason: "Done",
      },
    });
    expect(JSON.parse(text(made)).needs).toContain("a person's approval");
    const [proposal] = await project.projector.updateProposals();
    expect(proposal).toMatchObject({ state: "proposed", agent: "claude", baseState: "open" });
    const pull = await mcp.callTool({
      name: "propose_update",
      arguments: {
        target: `github:${REPO}#10`,
        change: [{ op: "set-state", to: "closed" }],
        reason: "x",
      },
    });
    expect(pull.isError).toBe(true);
    expect(text(pull)).toContain("never closes, reopens, or merges a pull request");
    const title = await mcp.callTool({
      name: "propose_update",
      arguments: { target: `github:${ISSUE}`, change: [{ op: "set-title", to: "x" }], reason: "x" },
    });
    expect(title.isError).toBe(true);
  });
});

describe("write tokens", () => {
  it("are taken out of the agent's environment, and a classic or OAuth one is not used", () => {
    const env: NodeJS.ProcessEnv = {
      [UPDATE_TOKEN_ENV.github]: ` ${WRITE_TOKEN} `,
      [UPDATE_TOKEN_ENV.notion]: `ntn_${"n".repeat(46)}`,
      GITHUB_TOKEN: READ_TOKEN,
    };
    expect(takeWriteTokens(env)).toEqual({ github: WRITE_TOKEN, notion: `ntn_${"n".repeat(46)}` });
    expect(env).toEqual({ GITHUB_TOKEN: READ_TOKEN });
    const lines: string[] = [];
    expect(
      checkedWriteTokens({ github: `ghp_${"a".repeat(36)}`, notion: "x" }, (line) =>
        lines.push(line),
      ),
    ).toEqual({});
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("ghp_");
  });

  it("go only to the API origin; a test origin must be http on 127.0.0.1", () => {
    expect(updateApiOrigin("github", {})).toBe("https://api.github.com");
    expect(updateApiOrigin("github", { [GITHUB_TEST_API_ENV]: "http://127.0.0.1:4567" })).toBe(
      "http://127.0.0.1:4567",
    );
    for (const value of ["https://example.com", "http://localhost:1", "http://127.0.0.1:1/x"]) {
      expect(() => updateApiOrigin("github", { [GITHUB_TEST_API_ENV]: value })).toThrow(
        UpdateError,
      );
    }
  });
});

describe("sendApprovedUpdates", () => {
  it("sends an approved update with exactly the listed requests, once", async () => {
    const id = await propose();
    const api = await fakeGitHub(SEND_ROUTES);
    const [report] = await send(api.origin);
    expect(report?.result).toEqual({
      outcome: "sent",
      detail: `https://github.com/${REPO}/issues/9#issuecomment-1`,
    });
    expect(api.seen.map(({ method, path }) => `${method} ${path.split("?")[0]}`)).toEqual([
      `GET ${ISSUE_PATH}`,
      `GET ${ISSUE_PATH}/comments`,
      `POST ${ISSUE_PATH}/comments`,
      `PATCH ${ISSUE_PATH}`,
    ]);
    expect(api.seen[2]?.body).toEqual({
      body: `Done in Commons.\n\n${githubProposalMarker(id)}`,
    });
    expect(new Set(api.seen.map((request) => request.authorization))).toEqual(
      new Set([`Bearer ${WRITE_TOKEN}`]),
    );
    expect((await project.projector.updateProposal(id))?.state).toBe("sent");
    // Recorded as sent, it never goes again.
    expect(await send(api.origin)).toEqual([]);
    expect(api.seen).toHaveLength(4);
  });

  it("sends nothing that is not approved, and nothing without a write token", async () => {
    await propose(false);
    const dismissed = await propose(false).catch(() => null);
    expect(dismissed).toBeNull();
    const api = await fakeGitHub(SEND_ROUTES);
    expect(await send(api.origin)).toEqual([]);
    expect(await send(api.origin, {} as { github: string })).toEqual([]);
    expect(api.seen).toEqual([]);
  });

  it("skips a proposal another live process is sending, and recovers one a crash left", async () => {
    const id = await propose();
    const claims = new UpdateClaims(home, TEST_PROJECT_ID);
    expect(await claims.take(id)).toBe("fresh");
    const api = await fakeGitHub(SEND_ROUTES);
    const [busy] = await send(api.origin);
    expect(busy?.result.outcome).toBe("busy");
    expect(api.seen).toEqual([]);
    // The process crashed after posting the comment and closing the issue.
    await claims.leave(id);
    const crashed = await fakeGitHub({
      [`GET ${ISSUE_PATH}`]: { body: { state: "closed", updated_at: "2026-12-04T11:00:00Z" } },
      [`GET ${ISSUE_PATH}/comments`]: {
        body: [{ body: `Done in Commons.\n\n${githubProposalMarker(id)}` }],
      },
    });
    const [recovered] = await send(crashed.origin);
    expect(recovered?.result).toEqual({ outcome: "sent" });
    expect(crashed.seen.map((request) => request.method)).toEqual(["GET", "GET"]);
    expect((await project.projector.updateProposal(id))?.state).toBe("sent");
  });

  it("lets only one of two processes recover a claim an ended process left, in any interleaving", async () => {
    const id = await propose();
    const crashed = new UpdateClaims(home, TEST_PROJECT_ID);
    expect(await crashed.take(id)).toBe("fresh");
    await crashed.leave(id);
    // Both look before either takes over: the interleaving that let the old
    // check-then-rename recover twice.
    const first = new UpdateClaims(home, TEST_PROJECT_ID);
    const second = new UpdateClaims(home, TEST_PROJECT_ID);
    const seenByFirst = await first.inspect(id);
    const seenBySecond = await second.inspect(id);
    expect(seenByFirst).toEqual({ generation: 0, state: "dead" });
    expect(seenBySecond).toEqual(seenByFirst);
    expect(await first.takeAfter(id, seenByFirst.generation)).toBe(true);
    expect(await second.takeAfter(id, seenBySecond.generation)).toBe(false);
    // Anyone who looks now sees the winner's live claim.
    expect(await new UpdateClaims(home, TEST_PROJECT_ID).inspect(id)).toEqual({
      generation: 1,
      state: "live",
    });
    expect(await new UpdateClaims(home, TEST_PROJECT_ID).take(id)).toBe("busy");
    // A process that looked even earlier, at no claim, can't take it either.
    expect(await new UpdateClaims(home, TEST_PROJECT_ID).takeAfter(id, -1)).toBe(false);
    // Once the winner finishes, the proposal is free again.
    await first.finish(id);
    expect(await new UpdateClaims(home, TEST_PROJECT_ID).inspect(id)).toEqual({
      generation: -1,
      state: "free",
    });
  });

  it("gives one recovery to many processes racing for a dead claim", async () => {
    const id = await propose();
    const crashed = new UpdateClaims(home, TEST_PROJECT_ID);
    await crashed.take(id);
    await crashed.leave(id);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => new UpdateClaims(home, TEST_PROJECT_ID).take(id)),
    );
    expect(results.filter((result) => result === "recovering")).toHaveLength(1);
    expect(results.filter((result) => result === "busy")).toHaveLength(7);
  });

  it("keeps the claim after a retry, so the next send recovers", async () => {
    const id = await propose();
    const down = await fakeGitHub({ [`GET ${ISSUE_PATH}`]: { status: 503, body: {} } });
    const [retry] = await send(down.origin);
    expect(retry?.result.outcome).toBe("retry");
    expect((await project.projector.updateProposal(id))?.state).toBe("approved");
    expect(await new UpdateClaims(home, TEST_PROJECT_ID).take(id)).toBe("recovering");
  });

  it(`stops at the per-device limit`, async () => {
    let now = 1_000_000;
    const limit = new SendLimit(home, () => now);
    for (let n = 0; n < 20; n += 1) {
      expect(await limit.take()).toBe(true);
    }
    expect(await new SendLimit(home, () => now).take()).toBe(false);
    now += 60_001;
    expect(await limit.take()).toBe(true);
  });
});

describe("commons updates", () => {
  it("refuses to approve outside a terminal, before it opens anything", async () => {
    const stdin = new PassThrough();
    const io = { stdin, stdout: new PassThrough(), stderr: new PassThrough() };
    await expect(
      updatesCommand(home, { action: "approve", id: "a".repeat(8) }, io, {}),
    ).rejects.toThrow(UsageError);
  });
});
