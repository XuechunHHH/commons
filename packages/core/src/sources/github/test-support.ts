// A fake GitHub API for the connector's tests, with fixtures written by hand
// (no real data): a repo, its issues, pull requests, reviews, milestones,
// docs, and one Projects board. It answers as a `fetch` function, and
// records every request with its headers, so tests can check where the
// token went.

import type { Projector } from "../../projector.js";
import { makeEvent, TEST_EPOCH_MS } from "../../test-support.js";
import type { SourceItemBody } from "../item.js";
import type { Fetch } from "./client.js";
import type { GitHubCursor, GitHubCursorStore, SourceSink } from "./import.js";

export const OWNER = "example-org";
export const NAME = "billing";
export const FULL = `${OWNER}/${NAME}`;
export const BRANCH = "main";
export const TOKEN =
  "github_pat_11FAKEFAKEFAKE0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH";
export const BOARD_ID = "PVT_kwDOfake01";
export const BOARD_URL = `https://github.com/orgs/${OWNER}/projects/3`;

type Json = Record<string, unknown>;

/** One request the fake saw. */
export type SeenRequest = { method: string; url: string; headers: Record<string, string> };

/** What a route answers: JSON with a status and headers, or a function of the request. */
export type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

export function issue(number: number, overrides: Json = {}): Json {
  return {
    number,
    title: `Issue ${number}`,
    state: "open",
    state_reason: null,
    body: `Body of issue ${number}.`,
    labels: [{ name: "billing" }],
    assignees: [{ login: "ana" }],
    milestone: { number: 1 },
    updated_at: `2026-11-${String(10 + (number % 15)).padStart(2, "0")}T10:00:00Z`,
    ...overrides,
  };
}

export function pull(number: number, overrides: Json = {}): Json {
  return issue(number, {
    title: `Pull ${number}`,
    pull_request: { merged_at: null },
    draft: false,
    ...overrides,
  });
}

export function milestone(number: number, overrides: Json = {}): Json {
  return {
    number,
    title: `Milestone ${number}`,
    description: "Ship invoices.",
    state: "open",
    open_issues: 3,
    closed_issues: 2,
    due_on: "2026-12-18T08:00:00Z",
    updated_at: "2026-11-01T09:00:00Z",
    ...overrides,
  };
}

/** A blob answer for `text`, base64 as GitHub sends it. */
export function blob(text: string): Json {
  const bytes = new TextEncoder().encode(text);
  return { encoding: "base64", content: btoa(String.fromCharCode(...bytes)) };
}

/** A fake API: routes by method and path with query, answers in order when a route has several. */
export class FakeGitHub {
  readonly requests: SeenRequest[] = [];
  readonly #routes = new Map<string, Answer[]>();
  readonly #lists = new Map<string, (url: URL) => Answer>();
  // GraphQL answers by the query's first word after "query(...)": the first field it reads.
  readonly #graphql: { match: RegExp; answer: (variables: Json) => Answer }[] = [];

  constructor(readonly origin = "https://api.github.com") {}

  /** Answers `GET <path>` (the path and its query, exactly) with `answers`, the last one repeating. */
  route(path: string, ...answers: Answer[]): this {
    this.#routes.set(`GET ${path}`, answers);
    return this;
  }

  /**
   * Serves `items` as GitHub serves the issues list: sorted by updated time,
   * oldest first, from `since`, 100 a page with `page=N` and a `Link` to the
   * next. `beforeEach` runs before each answer, so a test can change an issue
   * during the import.
   */
  issueList(items: Json[], beforeEach: (request: number) => void = () => undefined): this {
    let requests = 0;
    this.#lists.set(`/repos/${FULL}/issues`, (url) => {
      beforeEach(requests++);
      const since = url.searchParams.get("since");
      const page = Number(url.searchParams.get("page") ?? "1");
      const sorted = items
        .filter(
          (item) => since === null || Date.parse(String(item.updated_at)) >= Date.parse(since),
        )
        .sort((a, b) => Date.parse(String(a.updated_at)) - Date.parse(String(b.updated_at)));
      const shown = sorted.slice((page - 1) * 100, page * 100);
      const next = new URL(url.href);
      next.searchParams.set("page", String(page + 1));
      return {
        body: shown,
        headers: sorted.length > page * 100 ? { link: `<${next.href}>; rel="next"` } : {},
      };
    });
    return this;
  }

  /** Answers a GraphQL query whose text matches. */
  graphql(match: RegExp, answer: (variables: Json) => Answer): this {
    this.#graphql.push({ match, answer });
    return this;
  }

  /** A repo with the given issues, milestones, docs, and reviews, on one page each. */
  repo(options: {
    issues?: Json[];
    milestones?: Json[];
    docs?: Record<string, string>;
    reviews?: Record<number, Json[]>;
  }): this {
    this.route(`/repos/${OWNER}/${NAME}`, {
      body: { full_name: FULL, default_branch: BRANCH },
    });
    this.route(`/repos/${FULL}/milestones?state=all&per_page=100`, {
      body: options.milestones ?? [],
    });
    this.route(`/repos/${FULL}/issues?state=all&sort=updated&direction=asc&per_page=100`, {
      body: options.issues ?? [],
    });
    for (const [number, reviews] of Object.entries(options.reviews ?? {})) {
      this.route(`/repos/${FULL}/pulls/${number}/reviews?per_page=100`, { body: reviews });
    }
    const docs = Object.entries(options.docs ?? {});
    this.route(`/repos/${FULL}/git/trees/${BRANCH}?recursive=1`, {
      body: {
        truncated: false,
        tree: [
          { path: "src/index.ts", type: "blob", sha: "s0", size: 10 },
          ...docs.map(([path, text], index) => ({
            path,
            type: "blob",
            sha: `sha-${index}-${text.length}`,
            size: new TextEncoder().encode(text).length,
          })),
        ],
      },
    });
    docs.forEach(([path, text], index) => {
      this.route(
        `/repos/${FULL}/commits?path=${encodeURIComponent(path)}&sha=${BRANCH}&per_page=1`,
        { body: [{ commit: { committer: { date: "2026-11-20T12:00:00Z" } } }] },
      );
      this.route(`/repos/${FULL}/git/blobs/sha-${index}-${text.length}`, { body: blob(text) });
    });
    return this;
  }

  /** The fetch function the import gets. */
  readonly fetch: Fetch = async (url, init) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
      headers[name.toLowerCase()] = value;
    }
    const method = init.method ?? "GET";
    this.requests.push({ method, url, headers });
    if (init.signal?.aborted === true) {
      throw new DOMException("aborted", "AbortError");
    }
    const parsed = new URL(url);
    if (parsed.origin !== this.origin) {
      return json({ status: 599, body: { message: "wrong origin" } });
    }
    if (method === "POST" && parsed.pathname === "/graphql") {
      const request = JSON.parse(String(init.body)) as { query: string; variables: Json };
      const route = this.#graphql.find(({ match }) => match.test(request.query));
      return json(
        route === undefined
          ? { body: { data: null, errors: [{ type: "NOT_FOUND" }] } }
          : route.answer(request.variables),
      );
    }
    const served = this.#lists.get(parsed.pathname);
    if (method === "GET" && served !== undefined) {
      return json(served(parsed));
    }
    // `since` filters a list by updated time, as GitHub does.
    const since = parsed.searchParams.get("since");
    parsed.searchParams.delete("since");
    const answers = this.#routes.get(`${method} ${parsed.pathname}${parsed.search}`);
    if (answers === undefined || answers.length === 0) {
      return json({ status: 404, body: { message: "Not Found" } });
    }
    const answer = answers.length > 1 ? (answers.shift() as Answer) : (answers[0] as Answer);
    if (since !== null && Array.isArray(answer.body)) {
      return json({
        ...answer,
        body: answer.body.filter(
          (item: Json) => Date.parse(String(item.updated_at)) >= Date.parse(since),
        ),
      });
    }
    return json(answer);
  };

  /** The request paths with query, in order. */
  paths(): string[] {
    return this.requests.map(({ url }) => {
      const parsed = new URL(url);
      return `${parsed.pathname}${parsed.search}`;
    });
  }
}

function json(answer: Answer): Response {
  return new Response(JSON.stringify(answer.body ?? null), {
    status: answer.status ?? 200,
    headers: { "content-type": "application/json", ...(answer.headers ?? {}) },
  });
}

/** A board answer with these items, for the board items query. */
export function boardItems(nodes: Json[]): Answer {
  return {
    body: {
      data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } },
    },
  };
}

/** The repo's boards answer: one board. */
export function repoBoards(): Answer {
  return {
    body: {
      data: {
        repository: {
          projectsV2: {
            nodes: [{ id: BOARD_ID, title: "Billing board", url: BOARD_URL, closed: false }],
          },
        },
      },
    },
  };
}

/** A board item linked to an issue of this repo. */
export function linkedItem(id: string, number: number, column: string, overrides: Json = {}): Json {
  return {
    id,
    updatedAt: "2026-11-28T10:00:00Z",
    isArchived: false,
    content: { __typename: "Issue", number, repository: { nameWithOwner: FULL } },
    fieldValues: {
      nodes: [
        {
          __typename: "ProjectV2ItemFieldTextValue",
          text: `Issue ${number}`,
          field: { name: "Title" },
        },
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: column,
          field: { name: "Status" },
        },
        {
          __typename: "ProjectV2ItemFieldIterationValue",
          title: "Sprint 4",
          field: { name: "Sprint" },
        },
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: "High",
          field: { name: "Priority" },
        },
      ],
    },
    ...overrides,
  };
}

/** A draft item on the board. */
export function draftItem(id: string, title: string): Json {
  return {
    id,
    updatedAt: "2026-11-27T10:00:00Z",
    isArchived: false,
    content: { __typename: "DraftIssue", title, body: "Not filed yet." },
    fieldValues: {
      nodes: [
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: "Todo",
          field: { name: "Status" },
        },
      ],
    },
  };
}

/** A sink on a real Projector: each write is a signed-shape event applied to it. */
export function projectorSink(projector: Projector): SourceSink & { written: SourceItemBody[] } {
  const written: SourceItemBody[] = [];
  let counter = 0;
  let events = 0;
  return {
    written,
    projected: (externalId) => projector.projectedSourceItem("github", externalId),
    skips: (externalId) => projector.skipsExternalId("github", externalId),
    async write(body) {
      counter += 1;
      const event = makeEvent("SourceItemSeen", body, { ms: TEST_EPOCH_MS + counter });
      await projector.apply(event);
      written.push(body);
      events += 1;
    },
    projectEvents: async () => events,
  };
}

/** A cursor kept in memory. */
export function memoryCursor(initial: GitHubCursor | null = null): GitHubCursorStore & {
  current: GitHubCursor | null;
} {
  const store = {
    current: initial,
    load: async () => (store.current === null ? null : structuredClone(store.current)),
    save: async (cursor: GitHubCursor) => {
      store.current = structuredClone(cursor);
    },
  };
  return store;
}
