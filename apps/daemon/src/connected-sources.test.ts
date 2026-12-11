// Connected sources on this device (LLD-10): the test-only API origin, the
// settings file (no token in it), and the refresh `commons run` does every
// 10 minutes, with fake timers: only with a token, one line per refresh,
// and a second refresh that writes nothing.

import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GitHubImportError } from "@commons/core/sources/github";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ConnectedSource,
  canRefresh,
  importConnectedSource,
  loadSources,
  NOTION_TEST_API_ENV,
  notionApiOrigin,
  projectSink,
  SOURCE_REFRESH_MS,
  SourceRefresher,
  SourceSetupError,
  saveSource,
  takeSourceToken,
} from "./connected-sources.js";
import type { CommonsHome } from "./home.js";
import type { OpenProject } from "./open-project.js";
import {
  FAKE_NOTION,
  openTestProject,
  startFakeNotion,
  TEST_PROJECT_ID,
  temporaryHome,
} from "./test-support.js";

const TOKEN = "ntn_fake-token-for-tests";

// Waits on real timeouts: only intervals are fake.
async function until(check: () => boolean): Promise<void> {
  for (let waited = 0; !check(); waited += 20) {
    if (waited > 10_000) {
      throw new Error("timed out");
    }
    await sleep(20);
  }
}

let home: CommonsHome;
let cleanup: () => Promise<void>;
let project: OpenProject;
let fake: Awaited<ReturnType<typeof startFakeNotion>>;

beforeEach(async () => {
  ({ home, cleanup } = await temporaryHome());
  // The fake's edits are older than the project's clock, as real ones are.
  project = await openTestProject({ home });
  fake = await startFakeNotion({ edited: "2026-12-01T10:00:00.000Z" });
});

afterEach(async () => {
  vi.useRealTimers();
  await fake.close();
  await cleanup();
});

describe("notionApiOrigin", () => {
  it("is Notion's own unless a test names http on 127.0.0.1", () => {
    expect(notionApiOrigin({})).toBe("https://api.notion.com");
    expect(notionApiOrigin({ [NOTION_TEST_API_ENV]: "http://127.0.0.1:4567" })).toBe(
      "http://127.0.0.1:4567",
    );
    for (const value of [
      "https://evil.example",
      "http://localhost:4567",
      "http://127.0.0.1.evil.example",
      "http://127.0.0.1:4567/v1",
      "nonsense",
    ]) {
      expect(() => notionApiOrigin({ [NOTION_TEST_API_ENV]: value })).toThrow(SourceSetupError);
    }
  });
});

describe("takeSourceToken", () => {
  it("takes the Notion token out of the environment, so the agent never inherits it", () => {
    const env: NodeJS.ProcessEnv = { NOTION_TOKEN: ` ${TOKEN} `, PATH: "/bin" };
    expect(takeSourceToken(env)).toBe(TOKEN);
    expect(env).toEqual({ PATH: "/bin" });
    expect(takeSourceToken({ NOTION_TOKEN: "  " })).toBeUndefined();
  });
});

describe("connected sources", () => {
  it("keeps one entry per target, and reads a damaged file as none", async () => {
    await saveSource(home, TEST_PROJECT_ID, {
      system: "notion",
      target: FAKE_NOTION.page,
      cursor: null,
    });
    await saveSource(home, TEST_PROJECT_ID, {
      system: "notion",
      target: FAKE_NOTION.page,
      cursor: "2026-12-01T10:00:00.000Z",
    });
    expect(await loadSources(home, TEST_PROJECT_ID)).toEqual([
      { system: "notion", target: FAKE_NOTION.page, cursor: "2026-12-01T10:00:00.000Z" },
    ]);
  });

  it("the refresher runs every 10 minutes, with one line each time, and no token on disk", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await saveSource(home, TEST_PROJECT_ID, {
      system: "notion",
      target: FAKE_NOTION.page,
      cursor: null,
    });
    const lines: string[] = [];
    const refresher = new SourceRefresher({
      home,
      project: project,
      projectId: TEST_PROJECT_ID,
      tokens: { notion: TOKEN },
      env: { [NOTION_TEST_API_ENV]: fake.origin },
      out: (text) => lines.push(text),
    });
    refresher.start();
    // Nothing runs until the first interval.
    expect(fake.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 1);
    expect(lines).toEqual([`  Sources refreshed: Notion "Team notes": 5 items new or changed.`]);
    expect((await project.projector.sourceItems()).length).toBe(5);
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 2);
    expect(lines[1]).toBe(`  Sources refreshed: Notion "Team notes": 0 items new or changed.`);
    await refresher.stop();
    // The token went only to the fake API, and never into the settings file.
    expect(new Set(fake.requests.map((request) => request.authorization))).toEqual(
      new Set([`Bearer ${TOKEN}`]),
    );
    expect(await readFile(home.sourcesFile(TEST_PROJECT_ID), "utf8")).not.toContain(TOKEN);
  });

  it("does nothing without a token in the environment", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await saveSource(home, TEST_PROJECT_ID, {
      system: "notion",
      target: FAKE_NOTION.page,
      cursor: null,
    });
    const lines: string[] = [];
    const refresher = new SourceRefresher({
      home,
      project,
      projectId: TEST_PROJECT_ID,
      tokens: {},
      env: { [NOTION_TEST_API_ENV]: fake.origin },
      out: (text) => lines.push(text),
    });
    refresher.start();
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS * 2);
    await refresher.stop();
    expect(lines).toEqual([]);
    expect(fake.requests).toHaveLength(0);
  });

  it("says in one line when a refresh fails, and keeps running", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await saveSource(home, TEST_PROJECT_ID, {
      system: "notion",
      target: "b2b2b2b2-0000-4000-8000-000000000009",
      cursor: null,
    });
    const lines: string[] = [];
    const refresher = new SourceRefresher({
      home,
      project,
      projectId: TEST_PROJECT_ID,
      tokens: { notion: TOKEN },
      env: { [NOTION_TEST_API_ENV]: fake.origin },
      out: (text) => lines.push(text),
    });
    refresher.start();
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 1);
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 2);
    await refresher.stop();
    expect(lines[0]).toMatch(/not refreshed: The connection cannot see that page or database/);
    expect(lines[1]).toBe(lines[0]);
  });
});

/** A public repo on a fake GitHub API, in process: one issue, one pull request, no docs. */
function fakeGitHub() {
  const urls: string[] = [];
  const items = [
    {
      number: 1,
      title: "Invoices need a PDF",
      state: "open",
      state_reason: null,
      body: "Made-up issue body.",
      labels: [{ name: "billing" }],
      assignees: [{ login: "ana" }],
      milestone: null,
      updated_at: "2026-11-20T10:00:00Z",
    },
    {
      number: 2,
      title: "Attach the PDF",
      state: "closed",
      state_reason: null,
      body: "Closes #1.",
      labels: [],
      assignees: [],
      milestone: null,
      pull_request: { merged_at: "2026-11-21T10:00:00Z" },
      draft: false,
      updated_at: "2026-11-21T10:00:00Z",
    },
  ];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url.href);
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    const path = url.pathname;
    if (path === "/repos/example-org/billing") {
      return json({ full_name: "example-org/billing", default_branch: "main", private: false });
    }
    if (path.endsWith("/milestones")) {
      return json([]);
    }
    if (path.endsWith("/issues")) {
      const since = url.searchParams.get("since");
      return json(
        items.filter((item) => since === null || Date.parse(item.updated_at) >= Date.parse(since)),
      );
    }
    if (path.endsWith("/pulls/2/reviews")) {
      return json([]);
    }
    if (path.includes("/git/trees/")) {
      return json({ sha: "t", tree: [], truncated: false });
    }
    return new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, urls };
}

describe("a connected GitHub repo", () => {
  const repo: ConnectedSource = {
    system: "github",
    target: "example-org/billing",
    boards: [],
    withToken: false,
    cursor: null,
  };

  it("imports through importGitHub, keeps its cursor, and a second import writes none", async () => {
    const github = fakeGitHub();
    const context = {
      home,
      sink: projectSink(project),
      projectId: TEST_PROJECT_ID,
      tokens: {},
      fetch: github.fetch,
    };
    const first = await importConnectedSource(repo, context);
    expect(first).toMatchObject({ written: 2, unchanged: 0, stop: null });
    expect(new Set(github.urls.map((url) => new URL(url).origin))).toEqual(
      new Set(["https://api.github.com"]),
    );
    const [saved] = await loadSources(home, TEST_PROJECT_ID);
    expect(saved).toMatchObject({
      system: "github",
      target: "example-org/billing",
      withToken: false,
    });
    expect(saved?.cursor).toMatchObject({ v: 1, issuesSince: "2026-11-21T10:00:00Z" });
    const items = await project.projector.sourceItems();
    expect(items.map((item) => [item.type, item.via]).sort()).toEqual([
      ["issue", "daemon"],
      ["pull", "daemon"],
    ]);
    // A token in the environment is not sent for a repo connected without one.
    const again = await importConnectedSource(saved as ConnectedSource, {
      ...context,
      tokens: { github: `ghp_${"a".repeat(36)}` },
    });
    expect(again.written).toBe(0);
  });

  it("is not saved when GitHub has no such repo", async () => {
    const github = fakeGitHub();
    await expect(
      importConnectedSource(
        { ...repo, target: "example-org/missing" },
        {
          home,
          sink: projectSink(project),
          projectId: TEST_PROJECT_ID,
          tokens: {},
          fetch: github.fetch,
        },
      ),
    ).rejects.toThrow(GitHubImportError);
    expect(await loadSources(home, TEST_PROJECT_ID)).toEqual([]);
  });

  it("counts an item that makes no valid event, and goes on", async () => {
    const github = fakeGitHub();
    const sink = projectSink(project);
    const outcome = await importConnectedSource(repo, {
      home,
      sink: {
        ...sink,
        write: async (body) => (body.type === "pull" ? "invalid" : sink.write(body)),
      },
      projectId: TEST_PROJECT_ID,
      tokens: {},
      fetch: github.fetch,
    });
    expect(outcome).toMatchObject({ written: 1, skipped: 1, stop: null });
  });

  it("canRefresh: a repo connected without a token refreshes without one, and one with a token needs it", async () => {
    expect(canRefresh(repo, {})).toBe(true);
    const needsToken: ConnectedSource = { ...repo, system: "github", withToken: true };
    expect(canRefresh(needsToken, {})).toBe(false);
    expect(canRefresh(needsToken, { github: "github_pat_x" })).toBe(true);
    expect(canRefresh({ system: "notion", target: FAKE_NOTION.page, cursor: null }, {})).toBe(
      false,
    );
  });

  it("keeps an entry this version cannot read when it saves the file", async () => {
    await writeFile(
      home.sourcesFile(TEST_PROJECT_ID),
      JSON.stringify({ sources: [{ system: "jira", target: "X-1" }] }),
    );
    await saveSource(home, TEST_PROJECT_ID, repo);
    expect(await loadSources(home, TEST_PROJECT_ID)).toEqual([repo]);
    const raw = JSON.parse(await readFile(home.sourcesFile(TEST_PROJECT_ID), "utf8"));
    expect(raw.sources).toEqual([{ system: "jira", target: "X-1" }, repo]);
  });
});

describe("a connected folder", () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "commons-folder-"));
    await mkdir(join(folder, "adr"));
    await writeFile(join(folder, "README.md"), "# Team docs\n\nSee [ADR 1](adr/0001.md).\n");
    await writeFile(join(folder, "adr", "0001.md"), "# ADR 1: Use Relate\n");
    // The test project's clock starts at 0, so the files are as old as it.
    for (const path of [join(folder, "README.md"), join(folder, "adr", "0001.md"), folder]) {
      await utimes(path, 1, 1);
    }
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("refreshes with no token: new files once, then nothing, then an edited file", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const source: ConnectedSource = {
      system: "folder",
      target: folder,
      label: "docs",
      cursor: null,
    };
    expect(canRefresh(source, {})).toBe(true);
    await saveSource(home, TEST_PROJECT_ID, source);
    const lines: string[] = [];
    const refresher = new SourceRefresher({
      home,
      project,
      projectId: TEST_PROJECT_ID,
      tokens: {},
      env: {},
      out: (text) => lines.push(text),
    });
    refresher.start();
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 1);
    expect(lines[0]).toBe(`  Sources refreshed: Folder "docs": 3 items new or changed.`);
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 2);
    expect(lines[1]).toBe(`  Sources refreshed: Folder "docs": 0 items new or changed.`);
    // An edit, with a later modified time.
    await writeFile(join(folder, "adr", "0001.md"), "# ADR 1: Use Relate, revised\n");
    await utimes(join(folder, "adr", "0001.md"), 2, 2);
    await vi.advanceTimersByTimeAsync(SOURCE_REFRESH_MS);
    await until(() => lines.length === 3);
    expect(lines[2]).toBe(`  Sources refreshed: Folder "docs": 1 item new or changed.`);
    await refresher.stop();
    const items = await project.projector.sourceItems();
    expect(items.map((item) => item.externalId).sort()).toEqual([
      "docs",
      "docs/README.md",
      "docs/adr/0001.md",
    ]);
    expect(items.every((item) => item.url === null)).toBe(true);
    // Nothing synced names where the folder is.
    expect(JSON.stringify(items)).not.toContain(folder);
    expect(lines.join("\n")).not.toContain(folder);
  });

  it("says in one line, without the path, when the folder is gone", async () => {
    const source: ConnectedSource = {
      system: "folder",
      target: folder,
      label: "docs",
      cursor: null,
    };
    await rm(folder, { recursive: true, force: true });
    await expect(
      importConnectedSource(source, {
        home,
        sink: projectSink(project),
        projectId: TEST_PROJECT_ID,
        tokens: {},
      }),
    ).rejects.toThrow(SourceSetupError);
    const lines: string[] = [];
    await saveSource(home, TEST_PROJECT_ID, source);
    await new SourceRefresher({
      home,
      project,
      projectId: TEST_PROJECT_ID,
      tokens: {},
      env: {},
      out: (text) => lines.push(text),
    }).refresh();
    expect(lines).toEqual([
      `  Sources refreshed: Folder "docs" not refreshed: That folder does not exist, or this user cannot read it.`,
    ]);
  });
});
