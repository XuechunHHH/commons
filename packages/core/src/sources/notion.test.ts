// The Notion connector (LLD-10) against a fake Notion API with fixtures
// written by hand (no real data): the mapper (pages, the database, rows,
// people as names without emails), scope (only what is under the connected
// page), dedupe, incremental refresh, budgets, 429 with Retry-After, cancel,
// the secret scrub, and a token that goes only to the API origin.

import { describe, expect, it } from "vitest";
import { EventValidationError } from "../events.js";
import { makeEvent, openTestProjector } from "../test-support.js";
import { SECRET_PLACEHOLDER } from "../tools/secrets.js";
import { MAX_IMPORT_ITEMS } from "./budgets.js";
import type { ImportSink } from "./importer.js";
import type { SourceItemBody } from "./item.js";
import {
  importNotion,
  NOTION_API_ORIGIN,
  NOTION_API_VERSION,
  NotionError,
  notionIdFromUrl,
} from "./notion.js";

const API = "http://127.0.0.1:1";
const TOKEN = "ntn_test-token-not-real";

// Fixture IDs.
const ROOT = "11111111-1111-4111-8111-111111111111";
const SUB = "22222222-2222-4222-8222-222222222222";
const DATABASE = "33333333-3333-4333-8333-333333333333";
const SOURCE = "44444444-4444-4444-8444-444444444444";
const ROW_1 = "55555555-5555-4555-8555-555555555551";
const ROW_2 = "55555555-5555-4555-8555-555555555552";
const ROW_3 = "55555555-5555-4555-8555-555555555553";
const OUTSIDE = "66666666-6666-4666-8666-666666666666";
const COLUMN = "77777777-7777-4777-8777-777777777777";
const NESTED = "88888888-8888-4888-8888-888888888888";

/** The events' time: after every fixture's last edit. */
const NOW = Date.UTC(2026, 11, 8, 12);

function text(content: string) {
  return [{ type: "text", plain_text: content, text: { content } }];
}

function titleProperty(name: string, title: string) {
  return { [name]: { id: "title", type: "title", title: text(title) } };
}

type Json = Record<string, unknown>;

/** A made-up workspace: what the connection can see. */
function workspace() {
  const pages: Json[] = [
    {
      object: "page",
      id: ROOT,
      last_edited_time: "2026-12-01T10:00:00.000Z",
      in_trash: false,
      parent: { type: "workspace", workspace: true },
      properties: titleProperty("title", "Launch notes"),
    },
    {
      object: "page",
      id: SUB,
      last_edited_time: "2026-12-02T10:00:00.000Z",
      in_trash: false,
      parent: { type: "page_id", page_id: ROOT },
      properties: titleProperty("title", "Pricing ideas"),
    },
    {
      // Inside a column block on the root page.
      object: "page",
      id: NESTED,
      last_edited_time: "2026-12-02T11:00:00.000Z",
      in_trash: false,
      parent: { type: "block_id", block_id: COLUMN },
      properties: titleProperty("title", "Column notes"),
    },
    {
      object: "page",
      id: OUTSIDE,
      last_edited_time: "2026-12-03T10:00:00.000Z",
      in_trash: false,
      parent: { type: "workspace", workspace: true },
      properties: titleProperty("title", "Someone else's page"),
    },
  ];
  const rows: Json[] = [
    row(ROW_1, "Write the launch email", "2026-12-04T10:00:00.000Z", {
      status: { id: "opt-progress", name: "Doing it", color: "blue" },
      date: "2026-12-11",
      people: [
        { object: "user", id: "u1", name: "Ana Ruiz", person: { email: "ana@example.com" } },
        { object: "user", id: "u2", name: null, person: { email: "nameless@example.com" } },
      ],
      select: "High",
      tags: ["email", "launch"],
    }),
    row(ROW_2, "Check VAT rules", "2026-12-04T11:00:00.000Z", {
      status: { id: "opt-done", name: "Shipped", color: "green" },
    }),
    row(ROW_3, "Pick a date", "2026-12-04T12:00:00.000Z", {
      status: { id: "opt-todo", name: "Not started", color: "default" },
    }),
  ];
  const database: Json = {
    object: "database",
    id: DATABASE,
    // Notion writes a database's times with an offset instead of Z.
    last_edited_time: "2026-12-03T09:00:00.000+00:00",
    in_trash: false,
    parent: { type: "page_id", page_id: ROOT },
    title: text("Launch tasks"),
    description: text("What has to happen before launch."),
    data_sources: [{ id: SOURCE, name: "Launch tasks" }],
  };
  const dataSource: Json = {
    object: "data_source",
    id: SOURCE,
    last_edited_time: "2026-12-03T09:00:00.000Z",
    in_trash: false,
    parent: { type: "database_id", database_id: DATABASE },
    database_parent: { type: "page_id", page_id: ROOT },
    title: text("Launch tasks"),
    properties: {
      Tasks: { id: "title", name: "Tasks", type: "title", title: {} },
      Status: {
        id: "s%3At",
        name: "Status",
        type: "status",
        status: {
          options: [
            { id: "opt-todo", name: "Not started" },
            { id: "opt-progress", name: "Doing it" },
            { id: "opt-done", name: "Shipped" },
          ],
          groups: [
            { id: "g1", name: "To-do", option_ids: ["opt-todo"] },
            { id: "g2", name: "In progress", option_ids: ["opt-progress"] },
            { id: "g3", name: "Complete", option_ids: ["opt-done"] },
          ],
        },
      },
      "Due date": { id: "due", name: "Due date", type: "date", date: {} },
      Owner: { id: "own", name: "Owner", type: "people", people: {} },
      Priority: { id: "pri", name: "Priority", type: "select", select: {} },
      Tags: { id: "tag", name: "Tags", type: "multi_select", multi_select: {} },
      Notes: { id: "not", name: "Notes", type: "rich_text", rich_text: {} },
    },
  };
  const blocks: Record<string, Json[]> = {
    [ROOT]: [
      block("paragraph", "We launch the new invoices in December."),
      block("heading_2", "Open questions"),
      block("to_do", "Ask finance about PDFs"),
      { object: "block", id: SUB, type: "child_page", child_page: { title: "Pricing ideas" } },
      { object: "block", id: COLUMN, type: "column_list", column_list: {} },
      block("paragraph", "   "),
    ],
    [SUB]: [block("paragraph", "Keep the price per seat.")],
    [NESTED]: [block("quote", "Notes in a column.")],
    [OUTSIDE]: [block("paragraph", "Not for this project.")],
  };
  const blockParents: Record<string, Json> = {
    [COLUMN]: { type: "page_id", page_id: ROOT },
  };
  return { pages, rows, database, dataSource, blocks, blockParents };
}

function block(type: string, content: string): Json {
  return { object: "block", id: crypto.randomUUID(), type, [type]: { rich_text: text(content) } };
}

function row(
  id: string,
  title: string,
  edited: string,
  values: {
    status?: Json;
    date?: string;
    people?: Json[];
    select?: string;
    tags?: string[];
  },
): Json {
  return {
    object: "page",
    id,
    last_edited_time: edited,
    in_trash: false,
    parent: { type: "data_source_id", data_source_id: SOURCE, database_id: DATABASE },
    properties: {
      ...titleProperty("Tasks", title),
      Status: { id: "s%3At", type: "status", status: values.status ?? null },
      "Due date": {
        id: "due",
        type: "date",
        date: values.date === undefined ? null : { start: values.date },
      },
      Owner: { id: "own", type: "people", people: values.people ?? [] },
      Priority: {
        id: "pri",
        type: "select",
        select: values.select === undefined ? null : { name: values.select },
      },
      Tags: {
        id: "tag",
        type: "multi_select",
        multi_select: (values.tags ?? []).map((name) => ({ name })),
      },
      Notes: { id: "not", type: "rich_text", rich_text: text("internal notes") },
    },
  };
}

type Logged = { url: URL; method: string; init: RequestInit };

/**
 * A fake Notion API over `space`, as `fetch`. It answers like version
 * 2026-12-01: lists return only the title, plus what `filter_properties` names.
 */
function fakeNotion(
  space: ReturnType<typeof workspace>,
  options: { before?: (url: URL, count: number) => Response | undefined } = {},
) {
  const log: Logged[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const notFound = () => json({ object: "error", status: 404, code: "object_not_found" }, 404);
  const titleOnly = (page: Json, wanted?: string[]) => {
    const properties = page.properties as Record<string, { id: string; type: string }>;
    return {
      ...page,
      properties: Object.fromEntries(
        Object.entries(properties).filter(
          ([, value]) => value.type === "title" || wanted?.includes(decodeURIComponent(value.id)),
        ),
      ),
    };
  };
  const paged = (all: unknown[], cursor: unknown, size: unknown) => {
    const start = typeof cursor === "string" ? Number(cursor) : 0;
    const count = typeof size === "number" ? size : 100;
    const results = all.slice(start, start + count);
    const more = start + count < all.length;
    return {
      object: "list",
      results,
      has_more: more,
      next_cursor: more ? String(start + count) : null,
    };
  };
  const byEdit = (a: Json, b: Json) =>
    String(b.last_edited_time).localeCompare(String(a.last_edited_time));
  const fetch = async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    log.push({ url, method, init });
    const early = options.before?.(url, log.length);
    if (early !== undefined) {
      return early;
    }
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Json) : {};
    const path = url.pathname;
    const all = [...space.pages, ...space.rows];
    const routes: [string, RegExp, (id: string) => Response][] = [
      [
        "POST",
        /^\/v1\/search$/,
        () => {
          const results = [...all.map((page) => titleOnly(page)), space.dataSource].sort(byEdit);
          return json(paged(results, body.start_cursor, body.page_size));
        },
      ],
      [
        "POST",
        /^\/v1\/data_sources\/([^/]+)\/query$/,
        (id) => {
          if (id !== SOURCE) {
            return notFound();
          }
          const wanted = url.searchParams.getAll("filter_properties");
          const filter = body.filter as { last_edited_time?: { on_or_after?: string } } | undefined;
          const since = filter?.last_edited_time?.on_or_after;
          const rows = space.rows
            .filter((page) => since === undefined || String(page.last_edited_time) >= since)
            .sort(byEdit)
            .map((page) => titleOnly(page, wanted));
          return json(paged(rows, body.start_cursor, body.page_size));
        },
      ],
      [
        "GET",
        /^\/v1\/blocks\/([^/]+)\/children$/,
        (id) => {
          const blocks = space.blocks[id];
          return blocks === undefined
            ? notFound()
            : json(paged(blocks, url.searchParams.get("start_cursor") ?? undefined, 100));
        },
      ],
      [
        "GET",
        /^\/v1\/pages\/([^/]+)$/,
        (id) => {
          const page = all.find((candidate) => candidate.id === id);
          return page === undefined ? notFound() : json(page);
        },
      ],
      [
        "GET",
        /^\/v1\/databases\/([^/]+)$/,
        (id) => (id === DATABASE ? json(space.database) : notFound()),
      ],
      [
        "GET",
        /^\/v1\/data_sources\/([^/]+)$/,
        (id) => (id === SOURCE ? json(space.dataSource) : notFound()),
      ],
      [
        "GET",
        /^\/v1\/blocks\/([^/]+)$/,
        (id) => {
          const parent = space.blockParents[id];
          return parent === undefined ? notFound() : json({ object: "block", id, parent });
        },
      ],
    ];
    for (const [routeMethod, pattern, answer] of routes) {
      const match = pattern.exec(path);
      if (match !== null && routeMethod === method) {
        return answer(match[1] ?? "");
      }
    }
    return notFound();
  };
  return { fetch: fetch as typeof globalThis.fetch, log };
}

/** A sink over a real Projector, so dedupe compares what the store has. */
async function projectSink(options: { extraEvents?: number } = {}) {
  const projector = await openTestProjector();
  const written: SourceItemBody[] = [];
  let counter = 0;
  const sink: ImportSink = {
    projected: (system, externalId) => projector.projectedSourceItem(system, externalId),
    skips: (system, externalId) => projector.skipsExternalId(system, externalId),
    write: async (body) => {
      let event: ReturnType<typeof makeEvent<"SourceItemSeen">>;
      try {
        event = makeEvent("SourceItemSeen", body, { ms: NOW, counter: counter++ });
      } catch (error) {
        if (error instanceof EventValidationError) {
          return "invalid";
        }
        throw error;
      }
      const [outcome] = (await projector.apply(event)).outcomes;
      expect(outcome?.status).toBe("applied");
      written.push(body);
      return "written";
    },
    projectEvents: async () => (options.extraEvents ?? 0) + written.length,
  };
  return { projector, sink, written };
}

const noSleep = async () => undefined;

function run(
  fake: ReturnType<typeof fakeNotion>,
  sink: ImportSink,
  extra: Partial<Parameters<typeof importNotion>[0]> = {},
) {
  return importNotion({
    token: TOKEN,
    fetch: fake.fetch,
    apiOrigin: API,
    sleep: noSleep,
    target: ROOT,
    cursor: null,
    sink,
    ...extra,
  });
}

describe("notionIdFromUrl", () => {
  it.each([
    ["https://www.notion.so/Launch-notes-11111111111141118111111111111111", ROOT],
    ["https://app.notion.com/p/Launch-notes-11111111111141118111111111111111", ROOT],
    ["https://www.notion.so/team/11111111111141118111111111111111?v=abc", ROOT],
    ["https://example.notion.site/Notes-11111111111141118111111111111111/", ROOT],
    ["11111111-1111-4111-8111-111111111111", ROOT],
  ])("reads %s", (url, id) => {
    expect(notionIdFromUrl(url)).toBe(id);
  });

  it.each([
    "http://www.notion.so/Launch-notes-11111111111141118111111111111111",
    "https://notion.example.com/Launch-11111111111141118111111111111111",
    "https://www.notion.so/no-id-here",
    "not a url",
  ])("refuses %s", (url) => {
    expect(notionIdFromUrl(url)).toBeNull();
  });
});

describe("importNotion", () => {
  it("maps the pages under the target, its database, and the rows", async () => {
    const fake = fakeNotion(workspace());
    const { sink, written } = await projectSink();
    const result = await run(fake, sink);
    expect(result.root).toEqual({ kind: "page", title: "Launch notes" });
    expect(result.report).toMatchObject({ written: 7, unchanged: 0, stopped: null });
    const byId = new Map(written.map((body) => [body.externalId, body]));
    expect([...byId.keys()].sort()).toEqual(
      [ROOT, SUB, NESTED, DATABASE, ROW_1, ROW_2, ROW_3].sort(),
    );
    expect(byId.get(ROOT)).toEqual({
      system: "notion",
      externalId: ROOT,
      type: "page",
      url: "https://www.notion.so/11111111111141118111111111111111",
      title: "Launch notes",
      status: "open",
      updatedAt: "2026-12-01T10:00:00.000Z",
      excerpt:
        "We launch the new invoices in December.\nOpen questions\nAsk finance about PDFs\nPricing ideas",
      via: "daemon",
    });
    expect(byId.get(SUB)).toMatchObject({ parent: ROOT, excerpt: "Keep the price per seat." });
    // Under a column block: in scope, with no page parent.
    expect(byId.get(NESTED)).toMatchObject({ title: "Column notes" });
    expect(byId.get(NESTED)?.parent).toBeUndefined();
    expect(byId.get(DATABASE)).toEqual({
      system: "notion",
      externalId: DATABASE,
      type: "page",
      url: "https://www.notion.so/33333333333343338333333333333333",
      title: "Launch tasks",
      status: "open",
      updatedAt: "2026-12-03T09:00:00.000Z",
      excerpt: "What has to happen before launch.",
      parent: ROOT,
      via: "daemon",
    });
    expect(byId.get(ROW_1)).toEqual({
      system: "notion",
      externalId: ROW_1,
      type: "row",
      url: "https://www.notion.so/55555555555545558555555555555551",
      title: "Write the launch email",
      status: "doing",
      state: "Doing it",
      updatedAt: "2026-12-04T10:00:00.000Z",
      fields: { assignees: "Ana Ruiz", due: "2026-12-11", Priority: "High", Tags: "email, launch" },
      parent: DATABASE,
      via: "daemon",
    });
    expect(byId.get(ROW_2)).toMatchObject({ status: "done", state: "Shipped" });
    expect(byId.get(ROW_3)).toMatchObject({ status: "open", state: "Not started" });
    // People are names only: no email, and no one without a name.
    expect(JSON.stringify(written)).not.toContain("@");
    expect(JSON.stringify(written)).not.toContain("internal notes");
    // Rows are read with the properties they need named, as 2026-12-01 requires.
    const query = fake.log.find((entry) => entry.url.pathname.endsWith("/query"));
    expect(query?.url.searchParams.getAll("filter_properties").sort()).toEqual(
      ["due", "own", "pri", "s:t", "tag", "title"].sort(),
    );
  });

  it("never imports what is outside the target", async () => {
    const fake = fakeNotion(workspace());
    const { sink, written } = await projectSink();
    await run(fake, sink);
    expect(written.map((body) => body.externalId)).not.toContain(OUTSIDE);
    expect(fake.log.some((entry) => entry.url.pathname === `/v1/blocks/${OUTSIDE}/children`)).toBe(
      false,
    );
  });

  it("imports a database target and its rows", async () => {
    const fake = fakeNotion(workspace());
    const { sink, written } = await projectSink();
    const result = await run(fake, sink, { target: DATABASE });
    expect(result.root).toEqual({ kind: "database", title: "Launch tasks" });
    expect(written.map((body) => body.externalId).sort()).toEqual(
      [DATABASE, ROW_1, ROW_2, ROW_3].sort(),
    );
    expect(written.find((body) => body.externalId === DATABASE)?.parent).toBeUndefined();
  });

  it("writes nothing on a second run, with or without the cursor", async () => {
    const fake = fakeNotion(workspace());
    const { sink, written } = await projectSink();
    const first = await run(fake, sink);
    expect(first.cursor).toBe("2026-12-04T12:00:00.000Z");
    const again = await run(fake, sink);
    expect(again.report).toMatchObject({ written: 0, unchanged: 7 });
    const refresh = await run(fake, sink, { cursor: first.cursor });
    expect(refresh.report.written).toBe(0);
    expect(written).toHaveLength(7);
  });

  it("a refresh reads only what changed since the cursor, and writes the new version", async () => {
    const space = workspace();
    const fake = fakeNotion(space);
    const { sink, written } = await projectSink();
    const first = await run(fake, sink);
    // ROW_2 is edited a day later.
    const edited = space.rows[1] as Json;
    edited.last_edited_time = "2026-12-05T10:00:00.000Z";
    (edited.properties as Json).Status = {
      id: "s%3At",
      type: "status",
      status: { id: "opt-progress", name: "Doing it" },
    };
    fake.log.length = 0;
    const refresh = await run(fake, sink, { cursor: first.cursor });
    expect(refresh.report.written).toBe(1);
    expect(written.at(-1)).toMatchObject({ externalId: ROW_2, status: "doing" });
    expect(refresh.cursor).toBe("2026-12-05T10:00:00.000Z");
    const query = fake.log.find((entry) => entry.url.pathname.endsWith("/query"));
    expect(JSON.parse(String(query?.init.body)).filter).toEqual({
      timestamp: "last_edited_time",
      last_edited_time: { on_or_after: "2026-12-04T11:00:00.000Z" },
    });
    // Older pages are past the cursor: their text is not read again.
    expect(fake.log.some((entry) => entry.url.pathname === `/v1/blocks/${SUB}/children`)).toBe(
      false,
    );
  });

  it("stops at the item budget, says so, and keeps the cursor", async () => {
    const space = workspace();
    space.rows = Array.from({ length: 2_500 }, (_, index) => {
      const id = `55555555-5555-4555-8555-${String(index).padStart(12, "0")}`;
      const minute = String(index % 60).padStart(2, "0");
      return row(id, `Task ${index}`, `2026-12-04T10:${minute}:00.000Z`, {});
    });
    const fake = fakeNotion(space);
    const { sink, written } = await projectSink();
    const result = await run(fake, sink);
    expect(result.report.stopped).toBe("items");
    expect(result.report.written).toBe(MAX_IMPORT_ITEMS);
    expect(written).toHaveLength(MAX_IMPORT_ITEMS);
    expect(result.cursor).toBeNull();
    // It writes 2,000 events through a real store.
  }, 60_000);

  it("stops once the project passes its event budget", async () => {
    const { sink } = await projectSink({ extraEvents: 80_000 });
    const result = await run(fakeNotion(workspace()), sink);
    expect(result.report).toMatchObject({ stopped: "projectEvents", written: 0, requests: 0 });
    expect(result.root).toBeNull();
  });

  it("waits out a 429 for Retry-After seconds, then goes on", async () => {
    const waits: number[] = [];
    const slept: number[] = [];
    let limited = false;
    const fake = fakeNotion(workspace(), {
      before: (url) => {
        if (url.pathname !== "/v1/search" || limited) {
          return undefined;
        }
        limited = true;
        return new Response("{}", { status: 429, headers: { "Retry-After": "2" } });
      },
    });
    const { sink } = await projectSink();
    const result = await run(fake, sink, {
      onWait: (ms) => waits.push(ms),
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(waits).toEqual([2_000]);
    expect(slept).toEqual([2_000]);
    expect(result.report).toMatchObject({ written: 7, stopped: null });
  });

  it("returns what it did when a rate limit stops it on the first request", async () => {
    const fake = fakeNotion(workspace(), {
      before: (url) =>
        url.pathname.startsWith("/v1/pages/")
          ? new Response("{}", { status: 429, headers: { "Retry-After": "600" } })
          : undefined,
    });
    const { sink } = await projectSink();
    const result = await run(fake, sink);
    expect(result).toMatchObject({ root: null, cursor: null });
    expect(result.report).toMatchObject({ stopped: "rateLimited", written: 0 });
  });

  it("maps a row the same way whatever order Notion sends its properties in", async () => {
    const space = workspace();
    // Two date properties: which one is `due` must not depend on the order.
    const first = space.rows[0] as Json;
    (first.properties as Json).Start = { id: "sta", type: "date", date: { start: "2026-12-01" } };
    (space.dataSource.properties as Json).Start = { id: "sta", name: "Start", type: "date" };
    const fake = fakeNotion(space);
    const { sink, written } = await projectSink();
    await run(fake, sink);
    expect(written.find((body) => body.externalId === ROW_1)?.fields).toMatchObject({
      due: "2026-12-11",
      Start: "2026-12-01",
    });
    for (const row of space.rows) {
      row.properties = Object.fromEntries(Object.entries(row.properties as Json).reverse());
    }
    const again = await run(fake, sink);
    expect(again.report).toMatchObject({ written: 0, unchanged: 7 });
    expect(written).toHaveLength(7);
  });

  it("ends a cycle of parents as out of scope", async () => {
    const space = workspace();
    const a = "99999999-9999-4999-8999-99999999999a";
    const b = "99999999-9999-4999-8999-99999999999b";
    space.pages.push(
      {
        object: "page",
        id: a,
        last_edited_time: "2026-12-05T10:00:00.000Z",
        parent: { type: "page_id", page_id: b },
        properties: titleProperty("title", "A"),
      },
      {
        object: "page",
        id: b,
        last_edited_time: "2026-12-05T10:00:00.000Z",
        parent: { type: "page_id", page_id: a },
        properties: titleProperty("title", "B"),
      },
    );
    const { sink, written } = await projectSink();
    const result = await run(fakeNotion(space), sink);
    expect(result.report.stopped).toBeNull();
    expect(written.map((body) => body.externalId)).not.toContain(a);
  });

  it("stops when a rate limit asks for too long a wait", async () => {
    const fake = fakeNotion(workspace(), {
      before: (url) =>
        url.pathname === "/v1/search"
          ? new Response("{}", { status: 429, headers: { "Retry-After": "600" } })
          : undefined,
    });
    const { sink } = await projectSink();
    const result = await run(fake, sink);
    expect(result.report.stopped).toBe("rateLimited");
    expect(result.cursor).toBeNull();
  });

  it("stops when cancelled during a wait", async () => {
    const cancel = new AbortController();
    const fake = fakeNotion(workspace(), {
      before: (url) =>
        url.pathname === "/v1/search"
          ? new Response("{}", { status: 429, headers: { "Retry-After": "1" } })
          : undefined,
    });
    const { sink } = await projectSink();
    const result = await importNotion({
      token: TOKEN,
      fetch: fake.fetch,
      apiOrigin: API,
      target: ROOT,
      cursor: null,
      sink,
      signal: cancel.signal,
      onWait: () => cancel.abort(),
    });
    expect(result.report.stopped).toBe("cancelled");
  });

  it("scrubs a secret from a page's text before the event exists", async () => {
    const space = workspace();
    const secret = `ghp_${"a".repeat(36)}`;
    const notionToken = `ntn_${"b".repeat(46)}`;
    space.blocks[SUB] = [
      block("code", `export GITHUB_TOKEN=${secret}`),
      block("paragraph", `old token ${notionToken}`),
    ];
    const { sink, written } = await projectSink();
    const result = await run(fakeNotion(space), sink);
    const sub = written.find((body) => body.externalId === SUB);
    expect(sub?.excerpt).toBe(
      `export GITHUB_TOKEN=${SECRET_PLACEHOLDER}\nold token ${SECRET_PLACEHOLDER}`,
    );
    expect(JSON.stringify(written)).not.toContain(secret);
    expect(JSON.stringify(written)).not.toContain(notionToken);
    expect(result.report.secretsRemoved).toBe(2);
  });

  it("counts an item that makes no valid event, and goes on", async () => {
    const space = workspace();
    // Edited after the event's own time, which no event may claim.
    (space.rows[0] as Json).last_edited_time = "2027-01-01T00:00:00.000Z";
    const { sink, written } = await projectSink();
    const result = await run(fakeNotion(space), sink, { now: () => NOW });
    expect(result.report).toMatchObject({ invalid: 1, written: 6, stopped: null });
    expect(result.cursor).toBe("2026-12-04T12:00:00.000Z");
    expect(written.map((body) => body.externalId)).not.toContain(ROW_1);
  });

  it("leaves out an item the project retracted", async () => {
    const { sink, written } = await projectSink();
    const result = await run(fakeNotion(workspace()), {
      ...sink,
      skips: async (_system, externalId) => externalId === ROW_1,
    });
    expect(result.report.retracted).toBe(1);
    expect(written.map((body) => body.externalId)).not.toContain(ROW_1);
  });

  it("sends the token only to the API origin, with the pinned version and no redirects", async () => {
    const fake = fakeNotion(workspace());
    const { sink } = await projectSink();
    await run(fake, sink);
    expect(fake.log.length).toBeGreaterThan(0);
    for (const entry of fake.log) {
      expect(entry.url.origin).toBe(API);
      const headers = entry.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(headers["Notion-Version"]).toBe(NOTION_API_VERSION);
      expect(entry.init.redirect).toBe("error");
    }
  });

  it("goes to api.notion.com unless a test names another origin", async () => {
    const origins = new Set<string>();
    const { sink } = await projectSink();
    await expect(
      importNotion({
        token: TOKEN,
        fetch: (async (input: URL | RequestInfo) => {
          origins.add(new URL(String(input)).origin);
          return new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 });
        }) as typeof fetch,
        target: ROOT,
        cursor: null,
        sink,
      }),
    ).rejects.toThrow(
      new NotionError("unauthorized", "Notion refused the token (401 unauthorized)."),
    );
    expect([...origins]).toEqual([NOTION_API_ORIGIN]);
  });

  it("says when the connection cannot see the target", async () => {
    const { sink } = await projectSink();
    await expect(
      run(fakeNotion(workspace()), sink, { target: OUTSIDE.replace("6666", "9999") }),
    ).rejects.toThrow(/Content access/);
  });
});
