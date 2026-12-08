// The GitHub connector (LLD-10 PR B): the mappers on hand-written fixtures,
// a whole import into a real Projector, dedupe, the cursor, budgets, rate
// limits, cancel, the secret scrub, classic-token refusal, and that the
// token goes only to the API's own origin.

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_EXCERPT_LENGTH } from "../../events.js";
import { makeEvent, openTestProjector, TEST_EPOCH_MS } from "../../test-support.js";
import { SECRET_PLACEHOLDER } from "../../tools/secrets.js";
import { MAX_IMPORT_ITEMS } from "../budgets.js";
import { sourceEntityId } from "../ids.js";
import { SOURCE_FIELDS } from "../item.js";
import { GitHubImportError, type Sleep, sleepFor } from "./client.js";
import { type GitHubImportOptions, importGitHub, runGitHubImport } from "./import.js";
import {
  closingRefs,
  columnStatus,
  isPlainPath,
  isRepoDoc,
  mapBoardItem,
  mapIssue,
  mapMilestone,
  mapReviews,
  parseGitHubProjectUrl,
  parseGitHubRepo,
} from "./map.js";
import {
  BOARD_ID,
  BOARD_URL,
  boardItems,
  draftItem,
  FakeGitHub,
  FULL,
  issue,
  linkedItem,
  memoryCursor,
  milestone,
  NAME,
  OWNER,
  projectorSink,
  pull,
  repoBoards,
  TOKEN,
} from "./test-support.js";

const NO_EXTRA = { reviews: null, project: null, via: "browser" } as const;
const FAKE_SECRET = `ghp_${"A1b2C3d4E5".repeat(4)}`;

// A clock and timer that never wait, and record each wait.
function fakeTime() {
  let now = Date.UTC(2026, 11, 1);
  const waits: number[] = [];
  const sleep: Sleep = async (ms, signal) => {
    if (signal?.aborted === true) {
      throw new Error("aborted before the wait");
    }
    waits.push(ms);
    now += ms;
  };
  return { now: () => now, sleep, waits };
}

async function setup(fake: FakeGitHub, overrides: Partial<GitHubImportOptions> = {}) {
  const projector = await openTestProjector();
  const sink = projectorSink(projector);
  const cursor = memoryCursor();
  const time = fakeTime();
  const options: GitHubImportOptions = {
    repo: `https://github.com/${FULL}`,
    via: "browser",
    fetch: fake.fetch,
    sink,
    cursor,
    sleep: time.sleep,
    now: time.now,
    ...overrides,
  };
  return { projector, sink, cursor, time, options, run: () => importGitHub(options) };
}

describe("parsing", () => {
  it("reads a repo URL or owner/repo, and refuses anything else", () => {
    expect(parseGitHubRepo("https://github.com/example-org/billing")).toEqual({
      owner: "example-org",
      name: "billing",
    });
    expect(parseGitHubRepo(" example-org/billing.git/ ")).toEqual({
      owner: "example-org",
      name: "billing",
    });
    for (const bad of [
      "https://gitlab.com/a/b",
      "http://github.com/a/b",
      "https://github.com/a",
      "https://github.com/a/b/issues",
      "a/..",
      "-a/b",
    ]) {
      expect(() => parseGitHubRepo(bad)).toThrow(GitHubImportError);
    }
  });

  it("reads a Projects board URL", () => {
    expect(parseGitHubProjectUrl(BOARD_URL)).toEqual({ scope: "orgs", login: OWNER, number: 3 });
    expect(() => parseGitHubProjectUrl("https://github.com/orgs/a/projects/x")).toThrow();
  });

  it("knows which repo files are docs, and which paths a link holds as they are", () => {
    expect(["README.md", "docs/a/b.md", "adr/0001-x.md", "decisions/d.txt"].every(isRepoDoc)).toBe(
      true,
    );
    expect(["src/README.md", "docs/a.png", "adr/x.png", "readme.txt"].some(isRepoDoc)).toBe(false);
    expect(isPlainPath("docs/adr/0003-use-relate.md")).toBe(true);
    for (const path of [
      "docs/my notes.md",
      "docs/100%.md",
      "docs/a#b.md",
      "docs/../x.md",
      "docs/ü.md",
    ]) {
      expect(isPlainPath(path)).toBe(false);
    }
  });
});

describe("mappers", () => {
  it("maps an issue with its labels, assignees, and milestone", () => {
    expect(mapIssue(FULL, issue(12), NO_EXTRA)).toEqual({
      system: "github",
      externalId: `${FULL}#12`,
      type: "issue",
      url: `https://github.com/${FULL}/issues/12`,
      title: "Issue 12",
      status: "open",
      state: "open",
      updatedAt: "2026-11-22T10:00:00Z",
      excerpt: "Body of issue 12.",
      fields: { [SOURCE_FIELDS.labels]: "billing", [SOURCE_FIELDS.assignees]: "ana" },
      parent: `${FULL}/milestone/1`,
      via: "browser",
    });
    const closed = (reason: string) =>
      mapIssue(FULL, issue(1, { state: "closed", state_reason: reason }), NO_EXTRA);
    expect([closed("completed").status, closed("completed").state]).toEqual(["done", "closed"]);
    expect([closed("not_planned").status, closed("not_planned").state]).toEqual([
      "closed",
      "not planned",
    ]);
  });

  it("maps a PR's merged state, review summary, and closing refs", () => {
    const body =
      "Closes #3, fixes other-org/tools#9, and resolves https://github.com/example-org/billing/issues/4. See #5.";
    const merged = mapIssue(
      FULL,
      pull(7, { state: "closed", body, pull_request: { merged_at: "2026-11-20T10:00:00Z" } }),
      {
        ...NO_EXTRA,
        reviews: mapReviews([
          { user: { login: "bo" }, state: "CHANGES_REQUESTED" },
          { user: { login: "ana" }, state: "APPROVED" },
          { user: { login: "bo" }, state: "APPROVED" },
          { user: { login: "cy" }, state: "COMMENTED" },
        ]),
      },
    );
    expect(merged).toMatchObject({
      type: "pull",
      url: `https://github.com/${FULL}/pull/7`,
      status: "done",
      state: "merged",
      links: [`${FULL}#3`, "other-org/tools#9", `${FULL}#4`],
    });
    expect(merged.fields?.[SOURCE_FIELDS.reviews]).toBe("approved by bo, ana");
    expect(mapIssue(FULL, pull(8, { draft: true }), NO_EXTRA).state).toBe("draft");
    expect(mapIssue(FULL, pull(9, { state: "closed" }), NO_EXTRA).status).toBe("closed");
    expect(closingRefs(FULL, "closes #9", `${FULL}#9`)).toEqual([]);
    expect(mapReviews([{ user: { login: "x" }, state: "COMMENTED" }])).toBeNull();
  });

  it("maps a milestone with its due date and counts", () => {
    expect(mapMilestone(FULL, milestone(2, { state: "closed" }), "daemon")).toEqual({
      system: "github",
      externalId: `${FULL}/milestone/2`,
      type: "milestone",
      url: `https://github.com/${FULL}/milestone/2`,
      title: "Milestone 2",
      status: "done",
      state: "closed",
      updatedAt: "2026-11-01T09:00:00Z",
      excerpt: "Ship invoices.",
      fields: { open: "3", closed: "2", due: "2026-12-18" },
      via: "daemon",
    });
  });

  it("puts a linked board item's fields on the issue, and makes a draft its own item", () => {
    const board = { id: BOARD_ID, title: "Billing board", url: BOARD_URL };
    const linked = mapBoardItem(board, linkedItem("PVTI_1", 12, "In progress"), "browser");
    expect(linked).toEqual({
      kind: "linked",
      externalId: `${FULL}#12`,
      repo: FULL,
      number: 12,
      project: {
        column: "In progress",
        fields: { iteration: "Sprint 4", Priority: "High", project: "Billing board" },
        updatedAt: "2026-11-28T10:00:00Z",
      },
    });
    const merged = mapIssue(FULL, issue(12), {
      ...NO_EXTRA,
      project: linked.kind === "linked" ? linked.project : null,
    });
    expect(merged).toMatchObject({
      status: "doing",
      state: "In progress",
      updatedAt: "2026-11-28T10:00:00Z",
    });
    expect(merged.fields).toMatchObject({
      iteration: "Sprint 4",
      Priority: "High",
      labels: "billing",
    });
    const draft = mapBoardItem(board, draftItem("PVTI_2", "Try the new PDF library"), "browser");
    expect(draft).toMatchObject({
      kind: "draft",
      body: {
        externalId: `project/${BOARD_ID}/item/PVTI_2`,
        type: "project-item",
        url: BOARD_URL,
        status: "open",
        state: "Todo",
        fields: { project: "Billing board" },
      },
    });
    expect([columnStatus("Done"), columnStatus("In review"), columnStatus("Backlog")]).toEqual([
      "done",
      "doing",
      "open",
    ]);
  });
});

function fullRepo(boardTime = "2026-11-28T10:00:00Z"): FakeGitHub {
  return new FakeGitHub()
    .repo({
      milestones: [milestone(1)],
      issues: [
        issue(1),
        pull(2, {
          body: "Closes #1.",
          pull_request: { merged_at: "2026-11-12T11:00:00Z" },
          state: "closed",
        }),
        issue(3, { milestone: null }),
      ],
      reviews: { 2: [{ user: { login: "bo" }, state: "APPROVED" }] },
      docs: {
        "README.md": "# Billing\n\nThe billing rewrite.",
        "docs/adr/0001-use-relate.md": "# ADR 1: use Relate\n\nAccepted.",
        "docs/my notes.md": "# Notes",
      },
    })
    .graphql(/repository\(/, () => repoBoards())
    .graphql(/items\(/, () =>
      boardItems([
        linkedItem("PVTI_1", 3, "In progress", { updatedAt: boardTime }),
        draftItem("PVTI_2", "Try a PDF library"),
      ]),
    );
}

describe("an import", () => {
  it("writes every item once, with the board's fields on the issue's own item", async () => {
    const fake = fullRepo();
    const { projector, run } = await setup(fake, { token: TOKEN });
    const result = await run();
    expect(result.stopped).toBeNull();
    expect(result.repo).toBe(FULL);
    expect(result.writtenByType).toEqual({
      milestone: 1,
      issue: 2,
      pull: 1,
      doc: 2,
      "project-item": 1,
    });
    expect(result.skipped).toBe(1);
    expect(result.notes.join(" ")).toContain("left out 1 whose paths have spaces");
    const items = await projector.sourceItems();
    expect(items).toHaveLength(7);
    const three = items.find((item) => item.externalId === `${FULL}#3`);
    expect(three).toMatchObject({ status: "doing", type: "issue" });
    expect(three?.fields).toMatchObject({ iteration: "Sprint 4", project: "Billing board" });
    // The linked board item is not a second item.
    expect(items.filter((item) => item.type === "project-item").map((item) => item.title)).toEqual([
      "Try a PDF library",
    ]);
    const pr = items.find((item) => item.type === "pull");
    expect(pr?.fields[SOURCE_FIELDS.reviews]).toBe("approved by bo");
    expect(pr?.links).toEqual([await sourceEntityId("billing-rewrite", "github", `${FULL}#1`)]);
    expect(
      items.find((item) => item.type === "doc" && item.title === "ADR 1: use Relate")?.url,
    ).toBe(`https://github.com/${FULL}/blob/main/docs/adr/0001-use-relate.md`);
  });

  it("writes nothing the second time, on this device or another", async () => {
    const fake = fullRepo();
    const first = await setup(fake, { token: TOKEN });
    expect((await first.run()).written).toBe(7);
    const again = await first.run();
    expect(again.written).toBe(0);
    expect(again.stopped).toBeNull();
    // The cursor asks only for newer issues, and unchanged docs cost no request.
    expect(first.cursor.current?.issuesSince).toBe("2026-11-13T10:00:00Z");
    expect(
      fake.paths().filter((path) => path.includes("since=2026-11-13T10%3A00%3A00Z")),
    ).toHaveLength(1);
    expect(fake.paths().filter((path) => path.includes("/git/blobs/"))).toHaveLength(2);
    // Another device has no cursor, so it reads everything, and still writes nothing.
    const other = await runGitHubImport("https://api.github.com", {
      ...first.options,
      cursor: memoryCursor(),
    });
    expect(other.written).toBe(0);
    expect(other.unchanged).toBeGreaterThanOrEqual(7);
  });

  it("adds the board's fields to issues imported before without a token, once", async () => {
    // The board item changed before the issue did, so both imports map the issue's own time.
    const fake = fullRepo("2026-11-01T10:00:00Z");
    const tokenless = await setup(fake);
    expect((await tokenless.run()).written).toBe(6);
    const three = async () =>
      (await tokenless.projector.sourceItems()).find((item) => item.externalId === `${FULL}#3`);
    expect((await three())?.fields.project).toBeUndefined();
    // The same device adds a token: every issue is read again, and issue 3 gets its board.
    const withToken = { ...tokenless.options, token: TOKEN };
    const second = await importGitHub(withToken);
    expect(second.writtenByType).toMatchObject({ issue: 1, "project-item": 1 });
    expect(await three()).toMatchObject({ status: "doing", fields: { project: "Billing board" } });
    // Neither import writes again: the tokenless one has fewer fields at the same time.
    expect((await tokenless.run()).written).toBe(0);
    expect((await importGitHub(withToken)).written).toBe(0);
    expect((await importGitHub({ ...withToken, cursor: memoryCursor() })).written).toBe(0);
  });

  it("writes a newer version of an item, and never one a retraction names", async () => {
    const fake = new FakeGitHub().repo({ issues: [issue(1), issue(2)] });
    const { projector, run, cursor } = await setup(fake);
    expect((await run()).written).toBe(2);
    const id = await sourceEntityId("billing-rewrite", "github", `${FULL}#2`);
    await projector.apply(
      makeEvent(
        "Retracted",
        { target: id, targetKind: "SourceItemSeen", reason: "Shared by mistake." },
        { ms: TEST_EPOCH_MS + 100 },
      ),
    );
    fake.repo({
      issues: [
        issue(1, { title: "Renamed", updated_at: "2026-11-30T10:00:00Z" }),
        issue(2, { updated_at: "2026-11-30T10:00:00Z" }),
      ],
    });
    cursor.current = null;
    const second = await run();
    expect(second.written).toBe(1);
    expect(second.skipped).toBe(1);
    expect((await projector.sourceItems()).map((item) => item.title)).toEqual(["Renamed"]);
  });

  it("scrubs a secret from a body before the event exists, even one past the excerpt's limit", async () => {
    const long = `${"x".repeat(MAX_EXCERPT_LENGTH - 10)} ${FAKE_SECRET}`;
    const fake = new FakeGitHub().repo({
      issues: [
        issue(1, { body: `The key is ${FAKE_SECRET}, rotate it.` }),
        issue(2, { body: long }),
      ],
      milestones: [milestone(1, { title: `Due ${FAKE_SECRET}` })],
    });
    const { sink, run } = await setup(fake);
    const result = await run();
    expect(result.removedSecrets).toBe(3);
    const text = JSON.stringify(sink.written);
    expect(text).not.toContain("ghp_");
    expect(sink.written.find((body) => body.externalId === `${FULL}#1`)?.excerpt).toBe(
      `The key is ${SECRET_PLACEHOLDER}, rotate it.`,
    );
    expect(sink.written.find((body) => body.externalId === `${FULL}#2`)?.excerpt?.length).toBe(
      MAX_EXCERPT_LENGTH,
    );
  });
});

describe("budgets and limits", () => {
  it("stops at 2,000 items of 2,500, says why, and goes on from there next time", async () => {
    const issues = Array.from({ length: 2_500 }, (_, index) =>
      issue(index + 1, {
        milestone: null,
        labels: [],
        assignees: [],
        // Five issues a minute, so pages end in the middle of a second's issues.
        updated_at: new Date(Date.UTC(2026, 10, 1) + Math.floor(index / 5) * 60_000)
          .toISOString()
          .replace(".000Z", "Z"),
      }),
    );
    const fake = new FakeGitHub().repo({}).issueList(issues);
    const { run, cursor, sink } = await setup(fake);
    const result = await run();
    expect(result.written).toBe(MAX_IMPORT_ITEMS);
    expect(result.stopped).toMatchObject({ reason: "items" });
    expect(result.stopped?.message).toContain("2,000 items");
    // The cursor is at the last item written, so the next import asks from there.
    expect(cursor.current?.issuesSince).toBe(issues[MAX_IMPORT_ITEMS - 1]?.updated_at);
    const next = await run();
    expect(next.stopped).toBeNull();
    expect(next.written).toBe(500);
    expect(new Set(sink.written.map((body) => body.externalId)).size).toBe(2_500);
  }, 120_000);

  it("misses no issue when one changes during the import", async () => {
    const issues = Array.from({ length: 250 }, (_, index) =>
      issue(index + 1, {
        milestone: null,
        updated_at: new Date(Date.UTC(2026, 10, 1) + index * 60_000)
          .toISOString()
          .replace(".000Z", "Z"),
      }),
    );
    // After the first page, issue 1 changes, so it moves to the end of the list.
    const fake = new FakeGitHub().repo({}).issueList(issues, (request) => {
      if (request === 1) {
        (issues[0] as Record<string, unknown>).updated_at = "2026-11-30T00:00:00Z";
      }
    });
    const { run, sink } = await setup(fake);
    expect((await run()).stopped).toBeNull();
    const written = new Set(sink.written.map((body) => body.externalId));
    expect(written.size).toBe(250);
    // Issue 1 is written twice: its first version, then its change.
    expect(sink.written.filter((body) => body.externalId === `${FULL}#1`)).toHaveLength(2);
  });

  it("waits out a 429 with Retry-After, and says so while it waits", async () => {
    const fake = new FakeGitHub().repo({ issues: [issue(1)] });
    fake.route(
      `/repos/${FULL}/milestones?state=all&per_page=100`,
      { status: 429, headers: { "retry-after": "7" } },
      { body: [milestone(1)] },
    );
    const waiting: (number | null)[] = [];
    const { run, time } = await setup(fake, {
      onProgress: (progress) => waiting.push(progress.waitingUntil),
    });
    const result = await run();
    expect(result.stopped).toBeNull();
    expect(result.written).toBe(2);
    expect(time.waits).toEqual([7_000]);
    expect(waiting).toContain(Date.UTC(2026, 11, 1) + 7_000);
    expect(waiting.at(-1)).toBeNull();
  });

  it("waits for x-ratelimit-reset when the requests run out", async () => {
    const reset = Date.UTC(2026, 11, 1) / 1000 + 120;
    const fake = new FakeGitHub().repo({});
    fake.route(`/repos/${OWNER}/${NAME}`, {
      body: { full_name: FULL, default_branch: "main" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
    });
    const { run, time } = await setup(fake);
    expect((await run()).stopped).toBeNull();
    expect(time.waits).toEqual([120_000]);
  });

  it("stops when a rate limit lasts longer than an import waits", async () => {
    const fake = new FakeGitHub().repo({});
    fake.route(`/repos/${OWNER}/${NAME}`, { status: 403, headers: { "retry-after": "86400" } });
    const { run } = await setup(fake);
    const result = await run();
    expect(result.stopped).toMatchObject({ reason: "error", code: "rate-limited" });
    expect(result.stopped?.message).toContain("add a token");
  });

  it("stops when cancelled, during a rate-limit wait too", async () => {
    const fake = new FakeGitHub().repo({ issues: [issue(1)] });
    fake.route(`/repos/${OWNER}/${NAME}`, { status: 429, headers: { "retry-after": "30" } });
    const controller = new AbortController();
    const { run } = await setup(fake, {
      signal: controller.signal,
      // The real timer, cancelled while it waits.
      sleep: (ms, signal) => {
        setTimeout(() => controller.abort(), 5);
        return sleepFor(ms, signal);
      },
    });
    const result = await run();
    expect(result.stopped).toMatchObject({ reason: "cancelled" });
    // An abort before any request is a cancel.
    const before = await setup(new FakeGitHub().repo({}), { signal: AbortSignal.abort() });
    expect((await before.run()).stopped).toMatchObject({ reason: "cancelled" });
  });

  it("cancels between items without writing more", async () => {
    const controller = new AbortController();
    const fake = new FakeGitHub().repo({ issues: [issue(1), issue(2), issue(3)] });
    const { run, sink } = await setup(fake, { signal: controller.signal });
    const write = sink.write;
    sink.write = async (body) => {
      await write(body);
      controller.abort();
    };
    const result = await run();
    expect(result.stopped).toMatchObject({
      reason: "cancelled",
      message: "The import was cancelled.",
    });
    expect(result.written).toBe(1);
  });
});

describe("tokens", () => {
  it("refuses a classic token before any request", async () => {
    const fake = new FakeGitHub().repo({});
    for (const token of [`ghp_${"a".repeat(36)}`, "0123456789abcdef0123456789abcdef01234567"]) {
      const { run } = await setup(fake, { token });
      await expect(run()).rejects.toMatchObject({ code: "classic-token" });
    }
    await expect((await setup(fake, { token: "has space" })).run()).rejects.toMatchObject({
      code: "invalid-token",
    });
    expect(fake.requests).toEqual([]);
  });

  it("sends no token for a public repo, and asks no Projects query", async () => {
    const fake = fullRepo();
    const { run } = await setup(fake);
    expect((await run()).stopped).toBeNull();
    expect(fake.requests.some((request) => "authorization" in request.headers)).toBe(false);
    expect(fake.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("refuses a Projects board URL without a token", async () => {
    const { run } = await setup(new FakeGitHub(), { projects: [BOARD_URL] });
    await expect(run()).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("the token on the wire", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  async function listen(
    handler: (
      request: IncomingMessage,
      body: string,
    ) => { status: number; body: unknown; headers?: Record<string, string> },
  ) {
    const seen: { url: string; authorization: string | undefined }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
        const answer = handler(request, body);
        response.writeHead(answer.status, {
          "content-type": "application/json",
          ...answer.headers,
        });
        response.end(JSON.stringify(answer.body));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  it("goes only to the API's origin, and a link elsewhere stops the import", async () => {
    const elsewhere = await listen(() => ({ status: 200, body: [] }));
    const api = await listen((request) => {
      if (request.url === `/repos/${OWNER}/${NAME}`) {
        return { status: 200, body: { full_name: FULL, default_branch: "main" } };
      }
      // A next page on another origin, which would get the token if the import followed it.
      return {
        status: 200,
        body: [],
        headers: { link: `<${elsewhere.origin}/steal>; rel="next"` },
      };
    });
    const { options } = await setup(new FakeGitHub(), {
      token: TOKEN,
      fetch: (url, init) => fetch(url, init),
    });
    const result = await runGitHubImport(api.origin, options);
    expect(result.stopped).toMatchObject({ reason: "error", code: "invalid-response" });
    expect(api.seen.length).toBeGreaterThan(1);
    expect(api.seen.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(elsewhere.seen).toEqual([]);
  });
});
