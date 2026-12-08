// One GitHub import (LLD-10): a repo's milestones, its Projects (v2) boards
// when there is a token, its issues and pull requests since the cursor, and
// its docs, each mapped, scrubbed, and written only when the project lacks
// that version. It reads only; the caller passes the fetch, where the
// cursor is kept, and how items are read and written.

import { MAX_EXTERNAL_ID_LENGTH, MAX_SOURCE_URL_LENGTH } from "../../events.js";
import {
  type ImportBudget,
  type ImportUsage,
  MAX_IMPORT_DOC_BYTES,
  MAX_IMPORT_DOCS,
  MAX_IMPORT_ITEMS,
  MAX_IMPORT_REQUESTS,
  MAX_PROJECT_EVENTS_FOR_IMPORT,
  reachedBudget,
} from "../budgets.js";
import {
  needsWrite,
  type ProjectedSourceItem,
  SOURCE_FIELDS,
  type SourceItemBody,
  scrubSourceItem,
} from "../item.js";
import {
  checkGitHubToken,
  type Fetch,
  GITHUB_API_ORIGIN,
  GitHubClient,
  type GitHubErrorCode,
  GitHubImportError,
  ImportStopped,
  type Sleep,
  sleepFor,
} from "./client.js";
import {
  type BoardItem,
  blobText,
  boardUrl,
  docExternalId,
  docUrl,
  type GitHubProjectRef,
  type ImportPlace,
  isPlainPath,
  issueHeader,
  laterTime,
  latestCommitTime,
  list,
  mapBoardItem,
  mapDoc,
  mapIssue,
  mapMilestone,
  mapRepo,
  mapReviews,
  mapTree,
  type ProjectBoard,
  type ProjectFields,
  parseGitHubProjectUrl,
  parseGitHubRepo,
  type RepoInfo,
} from "./map.js";

/** What a device remembers between imports of one repo. It stays on the device, never in events. */
export type GitHubCursor = {
  /** The cursor's shape. A cursor of another shape is read as none. */
  v: 1;
  /**
   * Whether the issues since `issuesSince` were read with a token, so with
   * their Projects fields. An import with a token reads every issue again
   * when the last one had none, so the fields reach issues it read before.
   */
  boards: boolean;
  /** The updated time of the newest issue or PR read, so the next import asks only for newer ones. */
  issuesSince: string | null;
  /** Each doc's blob SHA at the last import, by path, so an unchanged doc costs no request. */
  docs: Record<string, string>;
};

/** Where the cursor is kept: the browser's registry, or the daemon's local settings. */
export type GitHubCursorStore = {
  load(): Promise<GitHubCursor | null>;
  save(cursor: GitHubCursor): Promise<void>;
};

/** How an import reads and writes the project. Every ID is a GitHub external ID. */
export type SourceSink = {
  /** What the project has of the item (`Projector.projectedSourceItem`). */
  projected(externalId: string): Promise<ProjectedSourceItem | null>;
  /** Whether a retraction names the item (`Projector.skipsExternalId`), so it never comes back. */
  skips(externalId: string): Promise<boolean>;
  /** Writes one version as a signed `SourceItemSeen` event. */
  write(body: SourceItemBody): Promise<void>;
  /** How many events the project holds now. */
  projectEvents(): Promise<number>;
};

/** Which part of the repo an import is reading. */
export type GitHubImportPhase = "repo" | "milestones" | "projects" | "issues" | "docs";

/** How far an import is, for a progress line. */
export type GitHubImportProgress = {
  phase: GitHubImportPhase;
  written: number;
  unchanged: number;
  requests: number;
  /** When a rate-limit wait ends, in ms since the epoch, or null while it isn't waiting. */
  waitingUntil: number | null;
};

/** What to import, and how. */
export type GitHubImportOptions = {
  /** `https://github.com/owner/repo` or `owner/repo`. */
  repo: string;
  /** A fine-grained token with read-only access, or null for a public repo. */
  token?: string | null;
  /** Projects (v2) boards to read besides the repo's own, by URL. They need a token. */
  projects?: readonly string[];
  via: ImportPlace;
  fetch: Fetch;
  sink: SourceSink;
  cursor: GitHubCursorStore;
  /** Aborting it cancels the import, during a rate-limit wait too. */
  signal?: AbortSignal;
  onProgress?: (progress: GitHubImportProgress) => void;
  /** Tests pass their own clock and timer. */
  sleep?: Sleep;
  now?: () => number;
};

/** Why an import stopped before the end. */
export type GitHubImportStop = {
  reason: ImportBudget | "cancelled" | "error";
  /** The GitHubImportError's code, for an error from GitHub. */
  code: GitHubErrorCode | null;
  message: string;
};

/** What one import did. */
export type GitHubImportResult = {
  /** The repo as GitHub names it, or as entered when GitHub never answered. */
  repo: string;
  /** Versions written, in all and by kind of item. */
  written: number;
  writtenByType: Record<"issue" | "pull" | "milestone" | "doc" | "project-item", number>;
  /** Items the project already had in this version. */
  unchanged: number;
  /** Items left out: retracted ones, and docs too large or with paths a link can't hold. */
  skipped: number;
  /** Secrets replaced by the scrub in the versions written. */
  removedSecrets: number;
  requests: number;
  /** Null when the import finished. */
  stopped: GitHubImportStop | null;
  /** What the import left out and why, as sentences. */
  notes: string[];
};

/** The repo's Projects boards the import reads on its own: the first this many. */
export const MAX_REPO_PROJECTS = 20;

const PAGE = 100;

/**
 * Imports one repo from GitHub's API at `https://api.github.com`. Throws
 * GitHubImportError, before any request, for a repo URL, token, or project
 * URL it can't use (a classic token is refused). After that it returns,
 * with `stopped` saying why it ended early: a budget, a cancel, or an error.
 */
export function importGitHub(options: GitHubImportOptions): Promise<GitHubImportResult> {
  return runGitHubImport(GITHUB_API_ORIGIN, options);
}

/**
 * `importGitHub` against another API origin. Only tests call it, with a
 * fake API on 127.0.0.1; the package doesn't export it.
 */
export async function runGitHubImport(
  origin: string,
  options: GitHubImportOptions,
): Promise<GitHubImportResult> {
  const repo = parseGitHubRepo(options.repo);
  const token =
    options.token === undefined || options.token === null || options.token.trim() === ""
      ? null
      : checkGitHubToken(options.token.trim());
  const boards = (options.projects ?? []).map(parseGitHubProjectUrl);
  if (boards.length > 0 && token === null) {
    throw new GitHubImportError(
      "unauthorized",
      "Reading a Projects board needs a token with read access to Projects.",
    );
  }
  const run = new Run(origin, options, token, boards, `${repo.owner}/${repo.name}`);
  return run.result(await run.go(repo.owner, repo.name));
}

const BUDGET_MESSAGES: Record<ImportBudget, string> = {
  items: `The import stopped after ${MAX_IMPORT_ITEMS.toLocaleString("en-US")} items, the most one import writes. Import again to go on.`,
  requests: `The import stopped after ${MAX_IMPORT_REQUESTS.toLocaleString("en-US")} requests, the most one import makes. Import again to go on.`,
  projectEvents: `The import stopped because the project holds ${MAX_PROJECT_EVENTS_FOR_IMPORT.toLocaleString("en-US")} events, the most a project may hold for an import.`,
};

class Run {
  readonly #options: GitHubImportOptions;
  readonly #client: GitHubClient;
  readonly #boards: GitHubProjectRef[];
  readonly #usage: ImportUsage = { items: 0, requests: 0, projectEvents: 0 };
  readonly #notes: string[] = [];
  #repo: string;
  #phase: GitHubImportPhase = "repo";
  #waitingUntil: number | null = null;
  #written = 0;
  #unchanged = 0;
  #skipped = 0;
  #removedSecrets = 0;
  readonly #byType: GitHubImportResult["writtenByType"] = {
    issue: 0,
    pull: 0,
    milestone: 0,
    doc: 0,
    "project-item": 0,
  };
  #cursor: GitHubCursor = emptyCursor();
  #cursorLoaded = false;

  constructor(
    origin: string,
    options: GitHubImportOptions,
    token: string | null,
    boards: GitHubProjectRef[],
    repo: string,
  ) {
    this.#options = options;
    this.#boards = boards;
    this.#repo = repo;
    const now = options.now ?? Date.now;
    this.#client = new GitHubClient({
      origin,
      token,
      fetch: options.fetch,
      usage: this.#usage,
      signal: options.signal,
      sleep: options.sleep ?? sleepFor,
      now,
      onWait: (until) => {
        this.#waitingUntil = until;
        this.#progress();
      },
    });
  }

  result(stopped: GitHubImportStop | null): GitHubImportResult {
    return {
      repo: this.#repo,
      written: this.#written,
      writtenByType: { ...this.#byType },
      unchanged: this.#unchanged,
      skipped: this.#skipped,
      removedSecrets: this.#removedSecrets,
      requests: this.#usage.requests,
      stopped,
      notes: [...this.#notes],
    };
  }

  async go(owner: string, name: string): Promise<GitHubImportStop | null> {
    try {
      this.#usage.projectEvents = await this.#options.sink.projectEvents();
      const loaded = await this.#options.cursor.load();
      this.#cursor = loaded?.v === 1 ? loaded : emptyCursor();
      this.#cursorLoaded = true;
      const info = mapRepo((await this.#get(`/repos/${owner}/${name}`)).body);
      this.#repo = info.fullName;
      this.#setPhase("milestones");
      await this.#milestones(info);
      const linked = new Map<string, ProjectFields>();
      if (this.#client.hasToken) {
        this.#setPhase("projects");
        await this.#projects(info, linked);
      }
      this.#setPhase("issues");
      await this.#issues(info, linked);
      this.#setPhase("docs");
      await this.#docs(info);
      return null;
    } catch (error) {
      if (error instanceof ImportStopped) {
        return {
          reason: error.reason,
          code: null,
          message:
            error.reason === "cancelled"
              ? "The import was cancelled."
              : BUDGET_MESSAGES[error.reason],
        };
      }
      if (error instanceof GitHubImportError) {
        return { reason: "error", code: error.code, message: error.message };
      }
      return {
        reason: "error",
        code: null,
        message: `The import stopped: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      if (this.#cursorLoaded) {
        await this.#options.cursor.save(this.#cursor);
      }
    }
  }

  #setPhase(phase: GitHubImportPhase): void {
    this.#phase = phase;
    this.#progress();
  }

  #progress(): void {
    this.#options.onProgress?.({
      phase: this.#phase,
      written: this.#written,
      unchanged: this.#unchanged,
      requests: this.#usage.requests,
      waitingUntil: this.#waitingUntil,
    });
  }

  async #get(pathOrUrl: string) {
    const answer = await this.#client.get(pathOrUrl);
    if (this.#waitingUntil !== null) {
      this.#waitingUntil = null;
      this.#progress();
    }
    return answer;
  }

  // Every page of a list, following `Link: rel="next"` on the API's own origin.
  async *#pages(path: string): AsyncGenerator<unknown[]> {
    let next: string | null = path;
    while (next !== null) {
      const answer = await this.#get(next);
      yield list(answer.body);
      next = answer.next;
    }
  }

  // Writes one version unless the project has it, or a retraction names it.
  async #offer(body: SourceItemBody, known?: ProjectedSourceItem | null): Promise<void> {
    const { sink, signal } = this.#options;
    if (signal?.aborted === true) {
      throw new ImportStopped("cancelled");
    }
    if (await sink.skips(body.externalId)) {
      this.#skipped += 1;
      return;
    }
    const projected = known === undefined ? await sink.projected(body.externalId) : known;
    if (projected?.retracted === true) {
      this.#skipped += 1;
      return;
    }
    // Scrub before the event exists, and before cutting the body to its limit.
    const { body: clean, removed } = scrubSourceItem(body);
    if (!needsWrite(projected, clean)) {
      this.#unchanged += 1;
      this.#progress();
      return;
    }
    // The request budget doesn't stop a write: no request is made.
    const budget = reachedBudget({ ...this.#usage, requests: 0 });
    if (budget !== null) {
      throw new ImportStopped(budget);
    }
    await sink.write(clean);
    this.#usage.items += 1;
    this.#usage.projectEvents += 1;
    this.#written += 1;
    this.#removedSecrets += removed;
    this.#byType[clean.type as keyof GitHubImportResult["writtenByType"]] += 1;
    this.#progress();
  }

  // Whether the project lacks this version of the item (needsWrite),
  // checked before the requests that only a write needs. `extraFields`
  // counts fields those requests may add.
  async #lacks(
    externalId: string,
    candidate: Pick<SourceItemBody, "updatedAt" | "fields">,
    extraFields = 0,
  ): Promise<ProjectedSourceItem | null | false> {
    const { sink } = this.#options;
    if (await sink.skips(externalId)) {
      this.#skipped += 1;
      return false;
    }
    const projected = await sink.projected(externalId);
    if (projected?.retracted === true) {
      this.#skipped += 1;
      return false;
    }
    if (!needsWrite(projected, candidate, extraFields)) {
      this.#unchanged += 1;
      this.#progress();
      return false;
    }
    return projected;
  }

  async #milestones(info: RepoInfo): Promise<void> {
    for await (const page of this.#pages(
      `/repos/${info.fullName}/milestones?state=all&per_page=${PAGE}`,
    )) {
      for (const answer of page) {
        await this.#offer(mapMilestone(info.fullName, answer, this.#options.via));
      }
    }
  }

  // Reads the boards: draft items are their own items, and an issue or PR
  // of this repo gets its board fields on its own item, not a second one.
  async #projects(info: RepoInfo, linked: Map<string, ProjectFields>): Promise<void> {
    const boards: ProjectBoard[] = [];
    for (const ref of this.#boards) {
      const board = await this.#board(ref);
      if (board !== null) {
        boards.push(board);
      }
    }
    try {
      const [owner, name] = info.fullName.split("/");
      const data = await this.#client.graphql(REPO_PROJECTS_QUERY, {
        owner,
        name,
        first: MAX_REPO_PROJECTS,
      });
      const nodes = (data as { repository?: { projectsV2?: { nodes?: unknown } } } | null)
        ?.repository?.projectsV2?.nodes;
      for (const node of list(nodes ?? [])) {
        const board = boardOf(node);
        if (board !== null && !boards.some((known) => known.id === board.id)) {
          boards.push(board);
        }
      }
    } catch (error) {
      this.#projectsFailed(error, "the repo's boards");
    }
    let elsewhere = 0;
    for (const board of boards) {
      try {
        for await (const item of this.#boardItems(board)) {
          if (item.kind === "draft") {
            await this.#offer(item.body);
          } else if (item.kind === "linked") {
            if (item.repo !== info.fullName) {
              elsewhere += 1;
              continue;
            }
            const known = linked.get(item.externalId);
            linked.set(
              item.externalId,
              known === undefined ? item.project : merge(known, item.project),
            );
          }
        }
      } catch (error) {
        this.#projectsFailed(error, `the board "${board.title}"`);
      }
    }
    if (elsewhere > 0) {
      this.#notes.push(
        `${elsewhere} board items are issues or pull requests of other repos. Import those repos to see them.`,
      );
    }
  }

  // A GitHub refusal of a board leaves the rest of the import going.
  #projectsFailed(error: unknown, what: string): void {
    if (
      error instanceof GitHubImportError &&
      (error.code === "unauthorized" || error.code === "not-found" || error.code === "http")
    ) {
      this.#notes.push(`Projects: ${what} couldn't be read. ${error.message}`);
      return;
    }
    throw error;
  }

  async #board(ref: GitHubProjectRef): Promise<ProjectBoard | null> {
    try {
      const data = (await this.#client.graphql(
        ref.scope === "orgs" ? ORG_PROJECT_QUERY : USER_PROJECT_QUERY,
        { login: ref.login, number: ref.number },
      )) as { owner?: { projectV2?: unknown } } | null;
      const board = boardOf(data?.owner?.projectV2 ?? null);
      if (board === null) {
        throw new GitHubImportError(
          "not-found",
          "GitHub has no such project, or the token can't see it.",
        );
      }
      return board;
    } catch (error) {
      this.#projectsFailed(
        error,
        `https://github.com/${ref.scope}/${ref.login}/projects/${ref.number}`,
      );
      return null;
    }
  }

  async *#boardItems(board: ProjectBoard): AsyncGenerator<BoardItem> {
    let after: string | null = null;
    for (;;) {
      const data = (await this.#client.graphql(BOARD_ITEMS_QUERY, {
        id: board.id,
        first: PAGE,
        after,
      })) as { node?: { items?: { nodes?: unknown; pageInfo?: Record<string, unknown> } } } | null;
      const items = data?.node?.items;
      if (items === undefined) {
        throw new GitHubImportError(
          "invalid-response",
          "GitHub sent an answer the import can't read.",
        );
      }
      for (const node of list(items.nodes ?? [])) {
        if (node !== null) {
          yield mapBoardItem(board, node, this.#options.via);
        }
      }
      const cursor = items.pageInfo?.endCursor;
      if (items.pageInfo?.hasNextPage !== true || typeof cursor !== "string") {
        return;
      }
      after = cursor;
    }
  }

  async #issues(info: RepoInfo, linked: Map<string, ProjectFields>): Promise<void> {
    // The first import with a token reads every issue again, for its board fields.
    if (this.#client.hasToken && !this.#cursor.boards) {
      this.#cursor.issuesSince = null;
    }
    this.#cursor.boards = this.#client.hasToken;
    const seen = new Set<string>();
    // Oldest change first, asking again from the last time read after each
    // page rather than by page number: an issue that changes during the
    // import moves to the end of the list, and page numbers would then skip
    // one. GitHub's `since` includes its own second, so the IDs already read
    // at that second are skipped.
    const base = `/repos/${info.fullName}/issues?state=all&sort=updated&direction=asc&per_page=${PAGE}`;
    let since = this.#cursor.issuesSince;
    let atSince = new Set<string>();
    let next: string | null = null;
    for (;;) {
      const answer = await this.#get(
        next ?? (since === null ? base : `${base}&since=${encodeURIComponent(since)}`),
      );
      const page = list(answer.body);
      let fresh = 0;
      for (const item of page) {
        const header = issueHeader(info.fullName, item);
        if (header.updatedAt === since && atSince.has(header.externalId)) {
          continue;
        }
        fresh += 1;
        seen.add(header.externalId);
        await this.#issue(info, item, linked.get(header.externalId) ?? null);
        if (header.updatedAt !== since) {
          since = header.updatedAt;
          atSince = new Set();
        }
        atSince.add(header.externalId);
        this.#cursor.issuesSince = since;
      }
      await this.#options.cursor.save(this.#cursor);
      if (page.length < PAGE || answer.next === null) {
        break;
      }
      // A whole page at one second, all read already: only its next page goes on.
      next = fresh === 0 ? answer.next : null;
    }
    // An issue whose board fields changed since its own last change, or that
    // the project has without board fields, isn't in the list above, which
    // asks by the issue's own time.
    for (const [externalId, project] of [...linked].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (seen.has(externalId)) {
        continue;
      }
      const projected = await this.#options.sink.projected(externalId);
      const stale =
        projected === null ||
        (!projected.retracted &&
          (Date.parse(project.updatedAt) > Date.parse(projected.updatedAt) ||
            projected.fields[SOURCE_FIELDS.project] === undefined));
      if (!stale) {
        continue;
      }
      const number = externalId.slice(info.fullName.length + 1);
      const { body } = await this.#get(`/repos/${info.fullName}/issues/${number}`);
      await this.#issue(info, body, project);
    }
  }

  async #issue(info: RepoInfo, answer: unknown, project: ProjectFields | null): Promise<void> {
    const via = this.#options.via;
    const first = mapIssue(info.fullName, answer, { reviews: null, project, via });
    // A pull request's reviews may add a field.
    const projected = await this.#lacks(first.externalId, first, first.type === "pull" ? 1 : 0);
    if (projected === false) {
      return;
    }
    if (first.type !== "pull") {
      await this.#offer(first, projected);
      return;
    }
    // Only a version that will be written costs the reviews request.
    const number = first.externalId.slice(info.fullName.length + 1);
    const reviews: unknown[] = [];
    for await (const page of this.#pages(
      `/repos/${info.fullName}/pulls/${number}/reviews?per_page=${PAGE}`,
    )) {
      reviews.push(...page);
    }
    await this.#offer(
      mapIssue(info.fullName, answer, { reviews: mapReviews(reviews), project, via }),
      projected,
    );
  }

  async #docs(info: RepoInfo): Promise<void> {
    if (!isPlainPath(info.defaultBranch)) {
      this.#notes.push(
        "Docs: the default branch's name can't be part of a link, so no docs were read.",
      );
      return;
    }
    const branch = encodeURIComponent(info.defaultBranch);
    const tree = mapTree(
      (await this.#get(`/repos/${info.fullName}/git/trees/${branch}?recursive=1`)).body,
    );
    if (tree.truncated) {
      this.#notes.push(
        "Docs: the repo is too large for GitHub to list in one answer, so some docs may be missing.",
      );
    }
    const docs = tree.docs.slice(0, MAX_IMPORT_DOCS);
    if (tree.docs.length > docs.length) {
      this.#notes.push(
        `Docs: read the first ${MAX_IMPORT_DOCS} of ${tree.docs.length}, the most one import reads.`,
      );
    }
    let large = 0;
    let unlinkable = 0;
    const kept: Record<string, string> = {};
    for (const doc of tree.docs) {
      const sha = this.#cursor.docs[doc.path];
      if (sha !== undefined) {
        kept[doc.path] = sha;
      }
    }
    // Paths gone from the tree leave the cursor; their items stay.
    this.#cursor.docs = kept;
    for (const doc of docs) {
      if (doc.size > MAX_IMPORT_DOC_BYTES) {
        large += 1;
        this.#skipped += 1;
        continue;
      }
      // A path that can't be part of the item's link or ID as it is, or that
      // would pass their limits, is left out rather than stopping the import.
      if (
        !isPlainPath(doc.path) ||
        docExternalId(info.fullName, doc.path).length > MAX_EXTERNAL_ID_LENGTH ||
        docUrl(info, doc.path).length > MAX_SOURCE_URL_LENGTH
      ) {
        unlinkable += 1;
        this.#skipped += 1;
        continue;
      }
      if (this.#cursor.docs[doc.path] === doc.sha) {
        this.#unchanged += 1;
        this.#progress();
        continue;
      }
      const commits = await this.#get(
        `/repos/${info.fullName}/commits?path=${encodeURIComponent(doc.path)}&sha=${branch}&per_page=1`,
      );
      const updatedAt = latestCommitTime(commits.body);
      if (updatedAt === null) {
        continue;
      }
      const projected = await this.#lacks(docExternalId(info.fullName, doc.path), { updatedAt });
      if (projected !== false) {
        const blob = await this.#get(`/repos/${info.fullName}/git/blobs/${doc.sha}`);
        await this.#offer(
          mapDoc(info, doc.path, blobText(blob.body), updatedAt, this.#options.via),
          projected,
        );
      }
      this.#cursor.docs[doc.path] = doc.sha;
    }
    if (large > 0) {
      this.#notes.push(`Docs: left out ${large} larger than ${MAX_IMPORT_DOC_BYTES / 1024} KB.`);
    }
    if (unlinkable > 0) {
      this.#notes.push(
        `Docs: left out ${unlinkable} whose paths have spaces, percent signs, or other characters a link can't hold as they are.`,
      );
    }
  }
}

function emptyCursor(): GitHubCursor {
  return { v: 1, boards: false, issuesSince: null, docs: {} };
}

// Two boards' fields for one issue: the first board's column and fields
// stay, the second adds what the first lacks, and the later time wins.
function merge(first: ProjectFields, second: ProjectFields): ProjectFields {
  return {
    column: first.column ?? second.column,
    fields: { ...second.fields, ...first.fields },
    updatedAt: laterTime(first.updatedAt, second.updatedAt),
  };
}

function boardOf(node: unknown): ProjectBoard | null {
  if (typeof node !== "object" || node === null) {
    return null;
  }
  const { id, title, url, closed } = node as Record<string, unknown>;
  const page = boardUrl(url);
  if (typeof id !== "string" || typeof title !== "string" || page === null || closed === true) {
    return null;
  }
  return { id, title: title.trim() === "" ? "Project" : title, url: page };
}

const BOARD_FIELDS = "id title url closed";

const REPO_PROJECTS_QUERY = `query($owner: String!, $name: String!, $first: Int!) {
  repository(owner: $owner, name: $name) { projectsV2(first: $first) { nodes { ${BOARD_FIELDS} } } }
}`;

const ORG_PROJECT_QUERY = `query($login: String!, $number: Int!) {
  owner: organization(login: $login) { projectV2(number: $number) { ${BOARD_FIELDS} } }
}`;

const USER_PROJECT_QUERY = `query($login: String!, $number: Int!) {
  owner: user(login: $login) { projectV2(number: $number) { ${BOARD_FIELDS} } }
}`;

const FIELD_NAME = "field { ... on ProjectV2FieldCommon { name } }";

const BOARD_ITEMS_QUERY = `query($id: ID!, $first: Int!, $after: String) {
  node(id: $id) {
    ... on ProjectV2 {
      items(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id updatedAt isArchived
          content {
            __typename
            ... on Issue { number repository { nameWithOwner } }
            ... on PullRequest { number repository { nameWithOwner } }
            ... on DraftIssue { title body }
          }
          fieldValues(first: 30) {
            nodes {
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue { name ${FIELD_NAME} }
              ... on ProjectV2ItemFieldTextValue { text ${FIELD_NAME} }
              ... on ProjectV2ItemFieldIterationValue { title ${FIELD_NAME} }
              ... on ProjectV2ItemFieldDateValue { date ${FIELD_NAME} }
              ... on ProjectV2ItemFieldNumberValue { number ${FIELD_NAME} }
            }
          }
        }
      }
    }
  }
}`;
