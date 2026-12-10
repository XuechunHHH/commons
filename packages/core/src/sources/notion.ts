// The Notion connector (LLD-10): reads one page or database that a person
// shared with their Notion connection, and everything under it, into source
// items. Pages become `page` items with the text of their first blocks, a
// database becomes a `page` item too, and its rows become `row` items with
// their title, status, select, date, and people properties (names only).
//
// It only reads. It takes a `fetch`, so the daemon and the tests share it;
// it runs in the daemon only, because Notion's API refuses browser calls.
// It sees only what the connection can see, which is Notion's own access
// model: search returns only pages and data sources shared with it.

import { compareCodeUnits } from "../canonical.js";
import { MAX_EXCERPT_LENGTH, MAX_FIELD_NAME_LENGTH, MAX_SOURCE_FIELDS } from "../events.js";
import {
  type ImportReport,
  type ImportSink,
  ImportStoppedError,
  SourceImport,
} from "./importer.js";
import { cutText, FIELD_LIST_SEPARATOR, SOURCE_FIELDS, type SourceItemBody } from "./item.js";

/**
 * The Notion API version this connector speaks, sent as `Notion-Version`.
 * 2026-12-01: databases hold data sources, which hold the rows; list
 * endpoints return only the title property unless `filter_properties`
 * names more; a person's `name` may be null.
 */
export const NOTION_API_VERSION = "2026-12-01";

/** The one origin the token goes to. Only a test passes another. */
export const NOTION_API_ORIGIN = "https://api.notion.com";

/** The page size of every list call, Notion's largest. */
const PAGE_SIZE = 100;

/** The longest wait a rate limit may ask for. A longer one stops the import. */
export const MAX_NOTION_RETRY_WAIT_MS = 60_000;

/** How many times one request is retried after a 429 before the import stops. */
export const MAX_NOTION_RETRIES = 5;

/**
 * How far before the cursor a refresh looks again. Notion rounds
 * `last_edited_time` to the minute, and search can lag behind an edit, so a
 * refresh reads the last hour again; dedupe makes that cost no events.
 */
export const NOTION_CURSOR_LOOKBACK_MS = 60 * 60 * 1000;

/** The most pages of top-level blocks read for one page's excerpt. */
const MAX_EXCERPT_BLOCK_PAGES = 3;

/** How far up the parent chain the scope check walks. */
const MAX_PARENT_DEPTH = 32;

/** The title of an item whose title is empty. */
const UNTITLED = "Untitled";

/** The property types a row brings in. */
const ROW_PROPERTY_TYPES = ["title", "status", "select", "multi_select", "date", "people"];

// Notion's own status groups, and the status they mean.
const STATUS_WORDS: readonly [RegExp, "open" | "doing" | "done"][] = [
  [/^(complete|completed|done)$/i, "done"],
  [/^(in progress|doing|started)$/i, "doing"],
  [/^(to-?do|to do|not started|backlog)$/i, "open"],
];

/** Why a Notion call failed, in words that never hold the token. */
export class NotionError extends Error {
  override readonly name = "NotionError";
  /** `unauthorized`: Notion refused the token. `notShared`: the connection cannot see the item. */
  readonly kind: "unauthorized" | "notShared" | "failed";
  /** The HTTP status Notion answered, if it answered. */
  readonly status: number | undefined;

  constructor(kind: NotionError["kind"], message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/**
 * The page or database ID a Notion link names, as a dashed lowercase UUID,
 * or null. It takes the 32 hex digits at the end of the path, as in
 * `https://www.notion.so/Tasks-2b9c0d3e1f2a4b5c8d9e0a1b2c3d4e5f`, or a bare ID.
 */
export function notionIdFromUrl(text: string): string | null {
  const bare = text.trim();
  let candidate: string;
  if (/^[0-9a-f]{32}$|^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bare)) {
    candidate = bare;
  } else {
    let url: URL;
    try {
      url = new URL(bare);
    } catch {
      return null;
    }
    const host = url.hostname;
    const isNotion =
      host === "notion.so" ||
      host.endsWith(".notion.so") ||
      host === "notion.com" ||
      host.endsWith(".notion.com") ||
      host.endsWith(".notion.site");
    if (url.protocol !== "https:" || !isNotion) {
      return null;
    }
    const match = /([0-9a-f]{32})$/i.exec(url.pathname.replace(/\/+$/, ""));
    if (match === null) {
      return null;
    }
    candidate = match[1] as string;
  }
  const hex = candidate.replaceAll("-", "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** An item's link: https on the one host a Notion item's URL may name. */
export function notionItemUrl(id: string): string {
  return `https://www.notion.so/${id.replaceAll("-", "")}`;
}

// The parts of Notion's objects the connector reads. Everything else is ignored.
type RichText = { plain_text?: unknown }[];
type NotionParent = {
  type?: string;
  page_id?: string;
  database_id?: string;
  data_source_id?: string;
  block_id?: string;
};
export type NotionObject = {
  object?: string;
  id: string;
  last_edited_time?: string;
  in_trash?: boolean;
  archived?: boolean;
  parent?: NotionParent;
};
export type NotionPage = NotionObject & {
  properties?: Record<string, NotionPropertyValue>;
};
type NotionUser = { object?: string; name?: string | null };
export type NotionPropertyValue = {
  id?: string;
  type?: string;
  title?: RichText;
  status?: { id?: string; name?: string } | null;
  select?: { name?: string } | null;
  multi_select?: { name?: string }[];
  date?: { start?: string | null } | null;
  people?: NotionUser[];
};
type StatusSchema = {
  options?: { id?: string; name?: string }[];
  groups?: { name?: string; option_ids?: string[] }[];
};
export type NotionDataSource = NotionObject & {
  title?: RichText;
  properties?: Record<string, { id?: string; name?: string; type?: string; status?: StatusSchema }>;
};
export type NotionDatabase = NotionObject & {
  title?: RichText;
  description?: RichText;
  data_sources?: { id: string }[];
};
type NotionBlock = NotionObject & { type?: string; [key: string]: unknown };
type NotionList<T> = { results?: T[]; has_more?: boolean; next_cursor?: string | null };

function plain(text: RichText | undefined): string {
  return (text ?? [])
    .map((part) => (typeof part.plain_text === "string" ? part.plain_text : ""))
    .join("");
}

function titleOr(text: string): string {
  return text.trim() === "" ? UNTITLED : text.trim();
}

function pageTitle(page: NotionPage): string {
  const title = Object.values(page.properties ?? {}).find((value) => value.type === "title");
  return titleOr(plain(title?.title));
}

/** A block's own text: its rich text, or a child page's or database's title. */
function blockText(block: NotionBlock): string {
  const type = block.type;
  if (type === undefined) {
    return "";
  }
  const content = block[type] as { rich_text?: RichText; title?: string } | undefined;
  if (content === undefined || content === null) {
    return "";
  }
  if (Array.isArray(content.rich_text)) {
    return plain(content.rich_text);
  }
  return typeof content.title === "string" ? content.title : "";
}

/** The text of top-level blocks, one line each, blank ones left out. */
export function notionBlocksText(blocks: readonly NotionBlock[]): string {
  return blocks
    .map(blockText)
    .filter((line) => line.trim() !== "")
    .join("\n");
}

// A Notion time in the form events take: UTC, with a Z. Notion writes some,
// such as a database's, with "+00:00" instead.
function utcTime(value: string | undefined): string {
  return new Date(Date.parse(value as string)).toISOString();
}

function excerptOf(text: string): { excerpt?: string } {
  // A little past the limit: the scrub runs before the cut, so a secret
  // across the limit is still found whole.
  const excerpt = cutText(text.trim(), MAX_EXCERPT_LENGTH * 2);
  return excerpt === "" ? {} : { excerpt };
}

/** A page as a `page` item, with the text of its first blocks. */
export function notionPageItem(
  page: NotionPage,
  text: string,
  parent: string | null,
): SourceItemBody {
  return {
    system: "notion",
    externalId: uuid(page.id) as string,
    type: "page",
    url: notionItemUrl(uuid(page.id) as string),
    title: pageTitle(page),
    status: "open",
    updatedAt: utcTime(page.last_edited_time),
    ...excerptOf(text),
    ...(parent === null ? {} : { parent }),
    via: "daemon",
  };
}

/** A database as a `page` item, as its rows' parent. */
export function notionDatabaseItem(
  database: NotionDatabase,
  parent: string | null,
): SourceItemBody {
  return {
    system: "notion",
    externalId: uuid(database.id) as string,
    type: "page",
    url: notionItemUrl(uuid(database.id) as string),
    title: titleOr(plain(database.title)),
    status: "open",
    updatedAt: utcTime(database.last_edited_time),
    ...excerptOf(plain(database.description)),
    ...(parent === null ? {} : { parent }),
    via: "daemon",
  };
}

/** The normalized status of a status option, from its Notion group, else from its name. */
function statusOf(
  option: { id?: string; name?: string },
  schema: StatusSchema | undefined,
): "open" | "doing" | "done" {
  const group = schema?.groups?.find(
    (candidate) => option.id !== undefined && candidate.option_ids?.includes(option.id) === true,
  );
  for (const name of [group?.name, option.name]) {
    const match = STATUS_WORDS.find(([pattern]) => name !== undefined && pattern.test(name.trim()));
    if (match !== undefined) {
      return match[1];
    }
  }
  return "open";
}

/** The names of the people in a people property. Never an email: a person without a name is left out. */
function peopleNames(people: readonly NotionUser[] | undefined): string[] {
  return (people ?? [])
    .map((person) => (typeof person.name === "string" ? person.name.trim() : ""))
    .filter((name) => name !== "");
}

/**
 * A database row as a `row` item: its title, its first status property by
 * name as `state` and `status`, its first people property as `assignees`
 * (names only, never emails), its first date as `due`, and each select,
 * multi-select, and other date or people property under its own name.
 */
export function notionRowItem(
  row: NotionPage,
  schema: NotionDataSource | undefined,
  database: string,
): SourceItemBody {
  const fields: Record<string, string> = {};
  const named: [string, string][] = [];
  let state: { name: string; status: "open" | "doing" | "done" } | undefined;
  let assignees: string | undefined;
  let due: string | undefined;
  // By name, so the same row maps to the same item whatever order Notion sends.
  const properties = Object.entries(row.properties ?? {}).sort(([a], [b]) =>
    compareCodeUnits(a, b),
  );
  for (const [name, value] of properties) {
    let text: string | undefined;
    if (value.type === "status" && value.status?.name !== undefined) {
      if (state === undefined) {
        const statusSchema = schema?.properties?.[name]?.status;
        state = { name: value.status.name, status: statusOf(value.status, statusSchema) };
        continue;
      }
      text = value.status.name;
    } else if (value.type === "select") {
      text = value.select?.name;
    } else if (value.type === "multi_select") {
      text = (value.multi_select ?? [])
        .map((option) => option.name ?? "")
        .filter((option) => option !== "")
        .join(FIELD_LIST_SEPARATOR);
    } else if (value.type === "date") {
      text = value.date?.start ?? undefined;
      if (due === undefined && text !== undefined) {
        due = text;
        continue;
      }
    } else if (value.type === "people") {
      text = peopleNames(value.people).join(FIELD_LIST_SEPARATOR);
      if (assignees === undefined && text !== "") {
        assignees = text;
        continue;
      }
    }
    if (text !== undefined && text.trim() !== "") {
      named.push([cutText(name, MAX_FIELD_NAME_LENGTH), text]);
    }
  }
  if (assignees !== undefined) {
    fields[SOURCE_FIELDS.assignees] = assignees;
  }
  if (due !== undefined) {
    fields[SOURCE_FIELDS.due] = due;
  }
  for (const [name, text] of named) {
    if (Object.keys(fields).length >= MAX_SOURCE_FIELDS) {
      break;
    }
    if (name.trim() !== "" && !Object.hasOwn(fields, name)) {
      fields[name] = text;
    }
  }
  return {
    system: "notion",
    externalId: uuid(row.id) as string,
    type: "row",
    url: notionItemUrl(uuid(row.id) as string),
    title: pageTitle(row),
    status: state?.status ?? "open",
    ...(state === undefined ? {} : { state: state.name }),
    updatedAt: utcTime(row.last_edited_time),
    ...(Object.keys(fields).length === 0 ? {} : { fields }),
    parent: database,
    via: "daemon",
  };
}

/** How the connector reaches Notion. */
export type NotionOptions = {
  /** The connection's token. It goes to the API origin only, never anywhere else. */
  token: string;
  fetch: typeof fetch;
  /** For tests only: a fake API. */
  apiOrigin?: string;
  /** Waits `ms`, or rejects when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Told each rate-limit wait, so the person sees it. */
  onWait?: (ms: number) => void;
  /** Cancels the import. */
  signal?: AbortSignal;
  now?: () => number;
};

/** What one Notion import did. */
export type NotionImportResult = {
  report: ImportReport;
  /** The newest `last_edited_time` the import read in full, for the next refresh. */
  cursor: string | null;
  /** The connected page or database, or null when the import stopped before it read it. */
  root: { kind: "page" | "database"; title: string } | null;
  /** Why it failed part way, when `report.stopped` is "failed". Never holds the token. */
  failure?: string;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new ImportStoppedError("cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ImportStoppedError("cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The wait a 429 asks for: `Retry-After` in seconds or as a date, else a backoff. */
function retryWaitMs(header: string | null, attempt: number, now: number): number {
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    const at = Date.parse(header);
    if (Number.isFinite(at)) {
      return Math.max(0, at - now);
    }
  }
  return 1000 * 2 ** attempt;
}

/** What counts each request a Notion client makes: an import's budget, or a send's. */
export type NotionRequestCounter = { request(): Promise<void> };

/**
 * The requests to Notion's API, all on one origin, with the token only
 * there, Notion's 429 and 529 waited out, and redirects refused. The import
 * and the update sender (LLD-12) share it.
 */
export class NotionClient {
  readonly #options: NotionOptions;
  readonly #origin: string;
  readonly #import: NotionRequestCounter;
  readonly #sleep: NonNullable<NotionOptions["sleep"]>;
  readonly #now: () => number;

  constructor(options: NotionOptions, run: NotionRequestCounter) {
    this.#options = options;
    this.#origin = options.apiOrigin ?? NOTION_API_ORIGIN;
    this.#import = run;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
  }

  async call<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    options: { query?: [string, string][]; body?: unknown } = {},
  ): Promise<T> {
    // Built on the one origin, from a path this module writes: an ID from
    // Notion is a UUID, checked before it goes into a path.
    const url = new URL(path, this.#origin);
    for (const [name, value] of options.query ?? []) {
      url.searchParams.append(name, value);
    }
    for (let attempt = 0; ; attempt += 1) {
      await this.#import.request();
      let response: Response;
      try {
        response = await this.#options.fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.#options.token}`,
            "Notion-Version": NOTION_API_VERSION,
            ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          // A redirect could carry the token to another host.
          redirect: "error",
          ...(this.#options.signal === undefined ? {} : { signal: this.#options.signal }),
        });
      } catch {
        if (this.#options.signal?.aborted === true) {
          throw new ImportStoppedError("cancelled");
        }
        throw new NotionError(
          "failed",
          "Could not reach Notion. Check the network, then try again.",
        );
      }
      if (response.status === 429 || response.status === 529) {
        const wait = retryWaitMs(response.headers.get("Retry-After"), attempt, this.#now());
        await response.body?.cancel();
        if (attempt >= MAX_NOTION_RETRIES || wait > MAX_NOTION_RETRY_WAIT_MS) {
          throw new ImportStoppedError("rateLimited");
        }
        this.#options.onWait?.(wait);
        await this.#sleep(wait, this.#options.signal);
        continue;
      }
      const body = (await response.json().catch(() => undefined)) as
        | (T & { code?: unknown })
        | undefined;
      if (response.ok && body !== undefined) {
        return body;
      }
      // Notion's codes are snake_case words; anything else is not shown.
      const code =
        typeof body?.code === "string" && /^[a-z_]{1,64}$/.test(body.code) ? body.code : "no code";
      if (response.status === 401) {
        throw new NotionError("unauthorized", "Notion refused the token (401 unauthorized).");
      }
      if (response.status === 404 || response.status === 403) {
        throw new NotionError(
          "notShared",
          `Notion answered ${response.status} (${code}): the connection cannot see it.`,
        );
      }
      throw new NotionError(
        "failed",
        `Notion answered ${response.status} (${code}). Try again later; an import keeps what it read.`,
        response.status,
      );
    }
  }

  /** Every result of a list call, page by page, until `stop` says so. */
  async *list<T>(
    method: "GET" | "POST",
    path: string,
    options: { query?: [string, string][]; body?: Record<string, unknown> } = {},
  ): AsyncGenerator<T> {
    let cursor: string | undefined;
    for (;;) {
      const query: [string, string][] = [...(options.query ?? [])];
      if (method === "GET") {
        query.push(["page_size", String(PAGE_SIZE)]);
        if (cursor !== undefined) {
          query.push(["start_cursor", cursor]);
        }
      }
      const body =
        method === "POST"
          ? {
              ...options.body,
              page_size: PAGE_SIZE,
              ...(cursor === undefined ? {} : { start_cursor: cursor }),
            }
          : undefined;
      const page = await this.call<NotionList<T>>(method, path, {
        query,
        ...(body === undefined ? {} : { body }),
      });
      for (const result of page.results ?? []) {
        yield result;
      }
      if (page.has_more !== true || typeof page.next_cursor !== "string") {
        return;
      }
      cursor = page.next_cursor;
    }
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Notion ID as a dashed lowercase UUID, or null when it is not one. */
function uuid(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const id = notionIdFromUrl(value);
  return id !== null && UUID_PATTERN.test(id) ? id : null;
}

type Ref = { kind: "page" | "database" | "data_source" | "block"; id: string };

function refKey(ref: Ref): string {
  return `${ref.kind}:${ref.id}`;
}

function parentRef(parent: NotionParent | undefined): Ref | null {
  const kinds = [
    ["page_id", "page"],
    ["database_id", "database"],
    ["data_source_id", "data_source"],
    ["block_id", "block"],
  ] as const;
  for (const [field, kind] of kinds) {
    if (parent?.type === field) {
      const id = uuid(parent[field]);
      return id === null ? null : { kind, id };
    }
  }
  return null;
}

const PARENT_PATHS = {
  page: "/v1/pages/",
  database: "/v1/databases/",
  data_source: "/v1/data_sources/",
  block: "/v1/blocks/",
} as const satisfies Record<Ref["kind"], string>;

function isLive(object: NotionObject): boolean {
  return (
    object.in_trash !== true &&
    object.archived !== true &&
    uuid(object.id) !== null &&
    typeof object.last_edited_time === "string" &&
    Number.isFinite(Date.parse(object.last_edited_time))
  );
}

/**
 * Imports the page or database `target` and what is under it: its pages,
 * its databases, and their rows, as far as the connection can see. With a
 * `cursor` from the last import, it reads only what changed since then
 * (less NOTION_CURSOR_LOOKBACK_MS). Throws NotionError when Notion refuses
 * the token or the target; a failure part way returns what it wrote.
 */
export async function importNotion(
  options: NotionOptions & { target: string; cursor: string | null; sink: ImportSink },
): Promise<NotionImportResult> {
  const run = new SourceImport(options.sink, options.signal);
  const client = new NotionClient(options, run);
  const target = uuid(options.target);
  if (target === null) {
    throw new NotionError("failed", "That is not a Notion page or database ID.");
  }
  const scope = new Map<string, boolean>();
  const known = new Map<string, Ref | null>();
  const remember = (ref: Ref, object: NotionObject) => {
    known.set(refKey(ref), parentRef(object.parent));
  };

  let rootPage: NotionPage | undefined;
  let rootDatabase: NotionDatabase | undefined;
  try {
    // Before any request: a project already past its budget reads nothing.
    await run.check();
  } catch (error) {
    if (error instanceof ImportStoppedError) {
      return { report: run.report(error.stop), cursor: options.cursor, root: null };
    }
    throw error;
  }
  try {
    try {
      rootPage = await client.call<NotionPage>("GET", `/v1/pages/${target}`);
    } catch (error) {
      // A database's ID is not a page: Notion answers 404 or 400.
      if (!(error instanceof NotionError) || (error.kind !== "notShared" && error.status !== 400)) {
        throw error;
      }
      rootDatabase = await client.call<NotionDatabase>("GET", `/v1/databases/${target}`);
    }
  } catch (error) {
    if (error instanceof ImportStoppedError) {
      return { report: run.report(error.stop), cursor: options.cursor, root: null };
    }
    if (error instanceof NotionError && error.kind === "notShared") {
      throw new NotionError(
        "notShared",
        "The connection cannot see that page or database. Add it under the connection's Content access, then try again.",
      );
    }
    throw error;
  }
  const rootKind = rootPage === undefined ? "database" : "page";
  scope.set(refKey({ kind: rootKind, id: target }), true);
  for (const source of rootDatabase?.data_sources ?? []) {
    const id = uuid(source.id);
    if (id !== null) {
      scope.set(refKey({ kind: "data_source", id }), true);
    }
  }
  const rootTitle =
    rootPage === undefined ? titleOr(plain(rootDatabase?.title)) : pageTitle(rootPage);

  let newest = options.cursor === null ? Number.NEGATIVE_INFINITY : Date.parse(options.cursor);
  const now = options.now ?? Date.now;
  // A time after now would make the next refresh skip real edits.
  const saw = (object: NotionObject) => {
    const edited = Date.parse(object.last_edited_time as string);
    if (edited <= now()) {
      newest = Math.max(newest, edited);
    }
  };
  const since =
    options.cursor === null ? null : Date.parse(options.cursor) - NOTION_CURSOR_LOOKBACK_MS;

  // Whether `ref` is the target or under it, walking up its parents.
  const inScope = async (ref: Ref, depth = 0): Promise<boolean> => {
    const key = refKey(ref);
    const cached = scope.get(key);
    if (cached !== undefined) {
      return cached;
    }
    if (depth >= MAX_PARENT_DEPTH) {
      return false;
    }
    // Out of scope until proven otherwise, so a cycle of parents ends here.
    scope.set(key, false);
    let parent: Ref | null | undefined = known.get(key);
    if (parent === undefined) {
      try {
        const object = await client.call<NotionObject>("GET", `${PARENT_PATHS[ref.kind]}${ref.id}`);
        parent = parentRef(object.parent);
      } catch (error) {
        if (!(error instanceof NotionError) || error.kind !== "notShared") {
          throw error;
        }
        parent = null;
      }
      known.set(key, parent);
    }
    const result =
      parent === undefined || parent === null ? false : await inScope(parent, depth + 1);
    scope.set(key, result);
    return result;
  };

  const pageText = async (id: string): Promise<string> => {
    const blocks: NotionBlock[] = [];
    let pages = 0;
    let text = "";
    let cursor: string | undefined;
    while (pages < MAX_EXCERPT_BLOCK_PAGES && text.length <= MAX_EXCERPT_LENGTH) {
      const query: [string, string][] = [["page_size", String(PAGE_SIZE)]];
      if (cursor !== undefined) {
        query.push(["start_cursor", cursor]);
      }
      const list = await client.call<NotionList<NotionBlock>>("GET", `/v1/blocks/${id}/children`, {
        query,
      });
      blocks.push(...(list.results ?? []));
      text = notionBlocksText(blocks);
      pages += 1;
      if (list.has_more !== true || typeof list.next_cursor !== "string") {
        break;
      }
      cursor = list.next_cursor;
    }
    return text;
  };

  let failure: string | undefined;
  let stopped: ImportReport["stopped"] = null;
  try {
    // 1. What changed, newest first, down to the cursor: only what the
    // connection can see.
    const pages = new Map<string, NotionPage>();
    const dataSources = new Map<string, NotionDataSource>();
    const activeSources = new Set<string>();
    if (
      rootPage !== undefined &&
      isLive(rootPage) &&
      (since === null || Date.parse(rootPage.last_edited_time as string) >= since)
    ) {
      pages.set(target, rootPage);
    }
    for (const source of rootDatabase?.data_sources ?? []) {
      const id = uuid(source.id);
      if (id !== null) {
        activeSources.add(id);
      }
    }
    for await (const result of client.list<NotionPage & NotionDataSource>("POST", "/v1/search", {
      body: { sort: { timestamp: "last_edited_time", direction: "descending" } },
    })) {
      if (typeof result.last_edited_time !== "string") {
        continue;
      }
      if (since !== null && Date.parse(result.last_edited_time) < since) {
        break;
      }
      if (!isLive(result)) {
        continue;
      }
      const id = uuid(result.id) as string;
      if (result.object === "page") {
        remember({ kind: "page", id }, result);
        if (!pages.has(id)) {
          pages.set(id, result);
        }
      } else if (result.object === "data_source") {
        remember({ kind: "data_source", id }, result);
        dataSources.set(id, result);
      }
    }

    // 2. Pages under the target, with their text. A row's data source is read below.
    for (const [id, page] of pages) {
      const parent = parentRef(page.parent);
      if (parent?.kind === "data_source" && id !== target) {
        if (await inScope(parent)) {
          activeSources.add(parent.id);
        }
        continue;
      }
      if (!(await inScope({ kind: "page", id }))) {
        continue;
      }
      const parentPage =
        id !== target && parent?.kind === "page" && (await inScope(parent)) ? parent.id : null;
      await run.offer(notionPageItem(page, await pageText(id), parentPage));
      saw(page);
    }
    for (const id of dataSources.keys()) {
      if (await inScope({ kind: "data_source", id })) {
        activeSources.add(id);
      }
    }

    // 3. Each database with changes, then its rows that changed.
    const databases = new Set<string>();
    for (const sourceId of activeSources) {
      // Read on its own rather than taken from search, so the schema is
      // whole whatever a list endpoint leaves out.
      const schema = await client.call<NotionDataSource>("GET", `/v1/data_sources/${sourceId}`);
      const databaseParent = parentRef(schema.parent);
      const databaseId =
        databaseParent?.kind === "database"
          ? databaseParent.id
          : rootDatabase !== undefined
            ? target
            : null;
      if (databaseId === null) {
        continue;
      }
      if (!databases.has(databaseId)) {
        const database =
          rootDatabase !== undefined && databaseId === target
            ? rootDatabase
            : await client.call<NotionDatabase>("GET", `/v1/databases/${databaseId}`);
        const parent = parentRef(database.parent);
        const parentPage =
          databaseId !== target && parent?.kind === "page" && (await inScope(parent))
            ? parent.id
            : null;
        databases.add(databaseId);
        if (isLive(database)) {
          await run.offer(notionDatabaseItem(database, parentPage));
          saw(database);
        }
      }
      const wanted = Object.values(schema.properties ?? {})
        .filter(
          (property) =>
            property.type !== undefined &&
            ROW_PROPERTY_TYPES.includes(property.type) &&
            typeof property.id === "string",
        )
        .map((property): [string, string] => [
          "filter_properties",
          safeDecode(property.id as string),
        ]);
      for await (const row of client.list<NotionPage>(
        "POST",
        `/v1/data_sources/${sourceId}/query`,
        {
          query: wanted,
          body: {
            sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
            ...(since === null
              ? {}
              : {
                  filter: {
                    timestamp: "last_edited_time",
                    last_edited_time: { on_or_after: new Date(since).toISOString() },
                  },
                }),
          },
        },
      )) {
        if (!isLive(row)) {
          continue;
        }
        await run.offer(notionRowItem(row, schema, databaseId));
        saw(row);
      }
    }
  } catch (error) {
    if (error instanceof ImportStoppedError) {
      stopped = error.stop;
    } else if (error instanceof NotionError) {
      stopped = "failed";
      failure = error.message;
    } else {
      throw error;
    }
  }
  // Newest first, so an import that stopped has not read everything older:
  // the cursor stays where it was.
  const cursor =
    stopped === null && Number.isFinite(newest) ? new Date(newest).toISOString() : options.cursor;
  return {
    report: run.report(stopped),
    cursor,
    root: { kind: rootKind, title: rootTitle },
    ...(failure === undefined ? {} : { failure }),
  };
}

// A property ID as Notion lists it is URL-encoded, such as "%3AUPp". It is
// decoded here, and the query string encodes it again.
function safeDecode(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}
