// Helpers shared by the daemon tests. Excluded from the build.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommonsHome } from "./home.js";
import type { DeviceIdentity } from "./identity.js";
import { type OpenProject, openProject } from "./open-project.js";
import type { ProjectSettings } from "./project.js";
import { DEFAULT_TEMPLATE } from "./template.js";

/** The project the tests use. */
export const TEST_PROJECT_ID = "billing-rewrite";

/** 2026-12-04T12:00:00Z, the tests' "now". */
export const TEST_NOW = Date.UTC(2026, 11, 4, 12);

/**
 * The identity of tests that use projects without sync. Its keys are zeros:
 * nothing signs or seals with them. Sync tests use `newTestIdentity`.
 */
export const TEST_IDENTITY: DeviceIdentity = {
  memberId: "ana-device",
  deviceId: "ana-device",
  name: "Ana",
  keys: {
    sign: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) },
    box: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
  },
};

export const TEST_SETTINGS: ProjectSettings = {
  id: TEST_PROJECT_ID,
  name: "Billing rewrite",
  goal: "Move invoicing to Stripe by January",
  creator: TEST_IDENTITY.memberId,
  template: DEFAULT_TEMPLATE,
};

/** A temporary Commons folder, removed by the returned cleanup function. */
export async function temporaryHome(): Promise<{
  home: CommonsHome;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "commons-"));
  const home = new CommonsHome(join(root, "home"));
  await home.ensure();
  return { home, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** A project on a fresh in-memory store, with a clock that advances 1 ms per read. */
export async function openTestProject(
  options: { now?: () => number; home?: CommonsHome; settings?: ProjectSettings } = {},
): Promise<OpenProject> {
  let tick = TEST_NOW;
  const now = options.now ?? (() => tick++);
  const project = await openProject({
    home: options.home ?? new CommonsHome("/nonexistent"),
    settings: options.settings ?? TEST_SETTINGS,
    identity: TEST_IDENTITY,
    file: ":memory:",
    now,
  });
  await project.memory.addMember(TEST_IDENTITY.name);
  return project;
}

/** A made-up Notion page with an inline task database of three rows, for the connector tests. */
export const FAKE_NOTION = {
  page: "a1a1a1a1-0000-4000-8000-000000000001",
  database: "a1a1a1a1-0000-4000-8000-000000000002",
  dataSource: "a1a1a1a1-0000-4000-8000-000000000003",
  rows: [
    "a1a1a1a1-0000-4000-8000-000000000011",
    "a1a1a1a1-0000-4000-8000-000000000012",
    "a1a1a1a1-0000-4000-8000-000000000013",
  ],
  /** The page's link, as Notion's Copy link gives it. */
  url: "https://www.notion.so/Team-notes-a1a1a1a1000040008000000000000001",
} as const;

/** One request the fake Notion API received. */
export type FakeNotionRequest = { method: string; path: string; authorization: string | undefined };

function richText(content: string) {
  return [{ type: "text", plain_text: content }];
}

/**
 * A fake Notion API on 127.0.0.1 that answers like version 2026-12-01 for
 * FAKE_NOTION: a page, its inline database, and three rows. `edited` sets
 * every item's last edit time.
 */
export async function startFakeNotion(
  options: { edited?: string } = {},
): Promise<{ origin: string; requests: FakeNotionRequest[]; close: () => Promise<void> }> {
  const edited = options.edited ?? "2026-12-01T10:00:00.000Z";
  const requests: FakeNotionRequest[] = [];
  const page = {
    object: "page",
    id: FAKE_NOTION.page,
    last_edited_time: edited,
    parent: { type: "workspace", workspace: true },
    properties: { title: { id: "title", type: "title", title: richText("Team notes") } },
  };
  const rows = FAKE_NOTION.rows.map((id, index) => ({
    object: "page",
    id,
    last_edited_time: edited,
    parent: {
      type: "data_source_id",
      data_source_id: FAKE_NOTION.dataSource,
      database_id: FAKE_NOTION.database,
    },
    properties: {
      Tasks: { id: "title", type: "title", title: richText(`Task ${index + 1}`) },
      Status: { id: "st", type: "status", status: { id: "o1", name: "Not started" } },
      "Due date": { id: "du", type: "date", date: { start: "2026-12-20" } },
    },
  }));
  const dataSource = {
    object: "data_source",
    id: FAKE_NOTION.dataSource,
    last_edited_time: edited,
    parent: { type: "database_id", database_id: FAKE_NOTION.database },
    properties: {
      Tasks: { id: "title", name: "Tasks", type: "title" },
      Status: { id: "st", name: "Status", type: "status", status: { options: [], groups: [] } },
      "Due date": { id: "du", name: "Due date", type: "date" },
    },
  };
  const database = {
    object: "database",
    id: FAKE_NOTION.database,
    last_edited_time: edited,
    parent: { type: "page_id", page_id: FAKE_NOTION.page },
    title: richText("Tasks"),
    data_sources: [{ id: FAKE_NOTION.dataSource, name: "Tasks" }],
  };
  const list = (results: unknown[]) => ({
    object: "list",
    results,
    has_more: false,
    next_cursor: null,
  });
  const routes: Record<string, unknown> = {
    [`GET /v1/pages/${FAKE_NOTION.page}`]: page,
    [`GET /v1/blocks/${FAKE_NOTION.page}/children`]: list([
      { object: "block", type: "paragraph", paragraph: { rich_text: richText("Made-up notes.") } },
    ]),
    "POST /v1/search": list([page, ...rows, dataSource]),
    [`GET /v1/data_sources/${FAKE_NOTION.dataSource}`]: dataSource,
    [`GET /v1/databases/${FAKE_NOTION.database}`]: database,
    [`POST /v1/data_sources/${FAKE_NOTION.dataSource}/query`]: list(rows),
  };
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const method = request.method ?? "GET";
    requests.push({ method, path, authorization: request.headers.authorization });
    request.resume();
    request.on("end", () => {
      const body = routes[`${method} ${path}`];
      response.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(body ?? { object: "error", code: "object_not_found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
