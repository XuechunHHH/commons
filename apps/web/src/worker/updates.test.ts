// Proposed updates in the worker (LLD-12): the sample's two proposals, an
// automatic proposal after a status change, approve and dismiss, the write
// token kept apart from the read tokens, and sends against a fake GitHub
// API on 127.0.0.1 through the test-only origin: the exact requests, a
// stale item, a retry that records nothing, one send at a time, and the
// token going only to the API.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySecretStore } from "@commons/core";
import { afterEach, describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../shared/sample";
import { startTestService, type TestService } from "./test-support";
import { githubWriteTokenSecret } from "./updates";

const WRITE_TOKEN =
  "github_pat_11WRITE0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
const REPO = "commons-sample/billing";
const ISSUE = `/repos/${REPO}/issues/15`;
// The version of #15 the sample's proposal was made against.
const BASE = "2026-12-04T19:07:30Z";
const COMMENT_URL = `https://github.com/${REPO}/issues/15#issuecomment-1`;

type Seen = { method: string; path: string; body: unknown; authorization: string | undefined };
type Reply = { status?: number; body?: unknown };

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

// A fake GitHub API on 127.0.0.1. A route is "METHOD /path" without the query.
async function fakeApi(routes: Record<string, Reply | (() => Reply)>) {
  const seen: Seen[] = [];
  let release: (() => void) | null = null;
  let held: Promise<void> | null = null;
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", async () => {
      const path = request.url ?? "";
      const entry: Seen = {
        method: request.method ?? "",
        path,
        body: text === "" ? undefined : JSON.parse(text),
        authorization: request.headers.authorization,
      };
      seen.push(entry);
      if (held !== null) {
        await held;
      }
      const route = routes[`${entry.method} ${path.split("?")[0]}`];
      const reply = typeof route === "function" ? route() : (route ?? { status: 404, body: {} });
      response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Every request the worker makes, so a test can tell where the token went.
  const fetched: { url: string; authorization: string | null }[] = [];
  const fetch = (url: string, init: RequestInit) => {
    fetched.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return globalThis.fetch(url, init);
  };
  return {
    origin,
    seen,
    fetched,
    github: { fetch, apiOrigin: origin },
    /** Holds every answer until the returned function is called. */
    hold: () => {
      held = new Promise((resolve) => {
        release = resolve;
      });
      return () => release?.();
    },
  };
}

const OPEN_ISSUE: Record<string, Reply> = {
  [`GET ${ISSUE}`]: { body: { state: "open", updated_at: BASE } },
  [`GET ${ISSUE}/comments`]: { body: [] },
  [`POST ${ISSUE}/comments`]: { status: 201, body: { html_url: COMMENT_URL } },
  [`PATCH ${ISSUE}`]: { body: { state: "closed" } },
};

async function githubProposal(service: TestService["service"]) {
  const { rows } = await service.handle("updates", { project: SAMPLE_ID });
  const row = rows.find((candidate) => candidate.system === "github");
  if (row === undefined) {
    throw new Error("the sample has no GitHub proposal");
  }
  return row;
}

async function approvedWithToken(api: Awaited<ReturnType<typeof fakeApi>>) {
  const started = await startTestService({
    github: api.github,
    secrets: new InMemorySecretStore(),
  });
  const { service } = started;
  const row = await githubProposal(service);
  await service.handle("decideUpdate", {
    project: SAMPLE_ID,
    proposal: row.id,
    decision: "approved",
  });
  await service.handle("saveGitHubWriteToken", { project: SAMPLE_ID, token: WRITE_TOKEN });
  return { ...started, row };
}

async function eventCount(service: TestService["service"]): Promise<number> {
  return (await service.handle("header", { project: SAMPLE_ID })).eventCount;
}

describe("the sample's proposed updates", () => {
  it("shows both, with the exact change, the full comment, the link, and who proposed it", async () => {
    const { service } = await startTestService();
    const view = await service.handle("updates", { project: SAMPLE_ID });
    expect(view.open).toBe(2);
    expect(view.githubWriteToken).toBe(false);
    expect((await service.handle("header", { project: SAMPLE_ID })).openUpdates).toBe(2);
    const github = view.rows.find((row) => row.system === "github");
    const notion = view.rows.find((row) => row.system === "notion");
    expect(github).toMatchObject({
      ref: `github:${REPO}#15`,
      number: "#15",
      type: "issue",
      changes: ["State: open → closed"],
      comment: '"Alert when a webhook event fails 6 times" is done in Commons, set by Ana Ruiz.',
      reason: 'Task "Alert when a webhook event fails 6 times" is done',
      proposedBy: { name: "Ana Ruiz" },
      agent: null,
      state: "proposed",
    });
    expect(github?.url).toBe(`https://github.com/${REPO}/issues/15`);
    expect(notion?.changes).toEqual(["Status: In progress → Done"]);
    // The board marks both cards. Each target shares a card with its linked task.
    const board = await service.handle("board", { project: SAMPLE_ID, now: Date.now() });
    const marked = board.cards.filter((card) => card.proposed);
    expect(marked.map((card) => card.linked?.id ?? card.id).sort()).toEqual(
      [github?.target, notion?.target].sort(),
    );
    for (const id of [marked[0]?.id, github?.target]) {
      const panel = await service.handle("boardItem", {
        project: SAMPLE_ID,
        id: id as string,
        now: Date.now(),
      });
      expect(panel.card.proposed).toBe(true);
    }
  });

  it("proposes the matching update right after a linked task's status changes", async () => {
    const { service } = await startTestService();
    const tasks = await service.handle("tasks", { project: SAMPLE_ID, now: Date.now() });
    const task = tasks.find((item) => item.title === "Tell finance about Stripe invoice PDFs");
    expect(task).toBeDefined();
    const before = await eventCount(service);
    await service.handle("setTaskStatus", {
      project: SAMPLE_ID,
      task: task?.id as string,
      status: "todo",
      note: null,
    });
    // The status change, then the proposal.
    expect(await eventCount(service)).toBe(before + 2);
    const { rows } = await service.handle("updates", { project: SAMPLE_ID });
    expect(rows[0]).toMatchObject({
      system: "notion",
      state: "proposed",
      changes: ["Status: In progress → Not started"],
    });
    // A task linked to nothing proposes nothing.
    // Only two of the sample's tasks link to an imported item.
    const plain = tasks.find(
      (item) =>
        item.status !== "done" &&
        item.title !== "Tell finance about Stripe invoice PDFs" &&
        item.title !== "Alert when a webhook event fails 6 times",
    );
    await service.handle("setTaskStatus", {
      project: SAMPLE_ID,
      task: plain?.id as string,
      status: "done",
      note: null,
    });
    expect(await eventCount(service)).toBe(before + 3);
  });

  it("approves and dismisses once, by any member, and a Notion update waits for the daemon", async () => {
    const { service } = await startTestService();
    const { rows } = await service.handle("updates", { project: SAMPLE_ID });
    const [first, second] = rows;
    await service.handle("decideUpdate", {
      project: SAMPLE_ID,
      proposal: first?.id as string,
      decision: "dismissed",
    });
    await expect(
      service.handle("decideUpdate", {
        project: SAMPLE_ID,
        proposal: first?.id as string,
        decision: "approved",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      service.handle("sendUpdate", { project: SAMPLE_ID, proposal: first?.id as string }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/conflict|unavailable/) });
    await service.handle("decideUpdate", {
      project: SAMPLE_ID,
      proposal: second?.id as string,
      decision: "approved",
    });
    const after = await service.handle("updates", { project: SAMPLE_ID });
    expect(after.open).toBe(1);
    expect(after.rows.find((row) => row.id === first?.id)?.state).toBe("dismissed");
    const notion = after.rows.find((row) => row.system === "notion");
    if (notion?.state === "approved") {
      await expect(
        service.handle("sendUpdate", { project: SAMPLE_ID, proposal: notion.id }),
      ).rejects.toThrow("Waiting for a computer with the Notion connector.");
    }
  });
});

describe("the GitHub write token", () => {
  it("is kept apart from the read tokens, labeled write, and refuses classic and OAuth tokens", async () => {
    const secrets = new InMemorySecretStore();
    const { service, registry, notices } = await startTestService({ secrets });
    await expect(
      service.handle("saveGitHubWriteToken", {
        project: SAMPLE_ID,
        token: `ghp_${"a".repeat(36)}`,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      service.handle("saveGitHubWriteToken", {
        project: SAMPLE_ID,
        token: `gho_${"a".repeat(36)}`,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await service.handle("githubWriteToken", { project: SAMPLE_ID })).toEqual({
      hasToken: false,
    });
    await service.handle("saveGitHubWriteToken", { project: SAMPLE_ID, token: WRITE_TOKEN });
    expect(githubWriteTokenSecret(SAMPLE_ID)).toContain("write");
    expect(new TextDecoder().decode(await secrets.get(githubWriteTokenSecret(SAMPLE_ID)))).toBe(
      WRITE_TOKEN,
    );
    expect((await service.handle("updates", { project: SAMPLE_ID })).githubWriteToken).toBe(true);
    expect(JSON.stringify(await registry.load())).not.toContain(WRITE_TOKEN);
    expect(JSON.stringify(notices)).not.toContain(WRITE_TOKEN);
    await service.handle("saveGitHubWriteToken", { project: SAMPLE_ID, token: null });
    expect(await secrets.get(githubWriteTokenSecret(SAMPLE_ID))).toBeUndefined();
  });

  it("is needed to send: an approved update without one sends nothing", async () => {
    const api = await fakeApi(OPEN_ISSUE);
    const { service } = await startTestService({ github: api.github });
    const row = await githubProposal(service);
    await service.handle("decideUpdate", {
      project: SAMPLE_ID,
      proposal: row.id,
      decision: "approved",
    });
    await expect(
      service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id }),
    ).rejects.toThrow("Needs a write token.");
    expect(api.seen).toEqual([]);
  });
});

describe("sending a GitHub update from the browser", () => {
  it("makes exactly the listed requests, with the token only to the API, and records sent", async () => {
    const api = await fakeApi(OPEN_ISSUE);
    const { service, registry, row } = await approvedWithToken(api);
    const before = await eventCount(service);
    expect(await service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id })).toEqual({
      outcome: "sent",
      detail: COMMENT_URL,
    });
    expect(api.seen.map((seen) => `${seen.method} ${seen.path.split("?")[0]}`)).toEqual([
      `GET ${ISSUE}`,
      `GET ${ISSUE}/comments`,
      `POST ${ISSUE}/comments`,
      `PATCH ${ISSUE}`,
    ]);
    expect(api.seen[3]?.body).toEqual({ state: "closed" });
    expect(api.seen[2]?.body).toEqual({
      body: `${row.comment}\n\n<!-- commons:proposal:${row.id} -->`,
    });
    expect(api.seen.every((seen) => seen.authorization === `Bearer ${WRITE_TOKEN}`)).toBe(true);
    expect(api.fetched.every(({ url }) => url.startsWith(`${api.origin}/`))).toBe(true);
    // One UpdateSent, and the claim is gone.
    expect(await eventCount(service)).toBe(before + 1);
    const sent = (await service.handle("updates", { project: SAMPLE_ID })).rows.find(
      (candidate) => candidate.id === row.id,
    );
    expect(sent).toMatchObject({ state: "sent", commentUrl: COMMENT_URL, detail: null });
    const record = (await registry.load())?.projects.find((project) => project.id === SAMPLE_ID);
    expect(record?.sendClaims ?? []).toEqual([]);
    // A sent update is never sent again.
    await expect(
      service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(api.seen).toHaveLength(4);
  });

  it("records stale when the issue changed since the proposal, and sends nothing", async () => {
    const api = await fakeApi({
      ...OPEN_ISSUE,
      [`GET ${ISSUE}`]: { body: { state: "closed", updated_at: "2026-12-04T21:40:00Z" } },
    });
    const { service, row } = await approvedWithToken(api);
    const result = await service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id });
    expect(result.outcome).toBe("stale");
    expect(api.seen.map((seen) => seen.method)).toEqual(["GET"]);
    const stale = (await service.handle("updates", { project: SAMPLE_ID })).rows.find(
      (candidate) => candidate.id === row.id,
    );
    expect(stale).toMatchObject({ state: "stale", detail: expect.stringMatching(/changed/) });
  });

  it("records nothing on a retry, keeps the claim, and the next send recovers once", async () => {
    let failing = true;
    const api = await fakeApi({
      ...OPEN_ISSUE,
      [`GET ${ISSUE}`]: () =>
        failing ? { status: 502 } : { body: { state: "open", updated_at: BASE } },
    });
    const { service, registry, row } = await approvedWithToken(api);
    const before = await eventCount(service);
    const result = await service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id });
    expect(result.outcome).toBe("retry");
    expect(await eventCount(service)).toBe(before);
    const claimed = (await registry.load())?.projects.find((project) => project.id === SAMPLE_ID);
    expect(claimed?.sendClaims).toEqual([row.id]);
    expect(
      (await service.handle("updates", { project: SAMPLE_ID })).rows.find(
        (candidate) => candidate.id === row.id,
      )?.state,
    ).toBe("approved");
    failing = false;
    expect(
      (await service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id })).outcome,
    ).toBe("sent");
    expect(await eventCount(service)).toBe(before + 1);
    expect(api.seen.filter((seen) => seen.method === "POST")).toHaveLength(1);
  });

  it("sends one update once at a time, so a second click sends nothing", async () => {
    const api = await fakeApi(OPEN_ISSUE);
    const { service, row } = await approvedWithToken(api);
    const release = api.hold();
    const first = service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id });
    // Wait until the first send reached GitHub.
    while (api.seen.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await expect(
      service.handle("sendUpdate", { project: SAMPLE_ID, proposal: row.id }),
    ).rejects.toThrow("This update is sending now.");
    release();
    expect((await first).outcome).toBe("sent");
    expect(api.seen.filter((seen) => seen.method === "POST")).toHaveLength(1);
    expect(api.seen.filter((seen) => seen.method === "PATCH")).toHaveLength(1);
  });
});
