// The pure mappers from GitHub's answers to `SourceItemSeen` bodies (LLD-10).
// Each reads only the fields it needs, refuses an answer of the wrong shape,
// and builds URLs and IDs from the repo's own name, never from a URL in the
// answer, so every importer writes the same item.

import {
  MAX_FIELD_NAME_LENGTH,
  MAX_SOURCE_FIELDS,
  MAX_SOURCE_LINKS,
  MAX_STATE_LENGTH,
} from "../../events.js";
import { cutText, FIELD_LIST_SEPARATOR, SOURCE_FIELDS, type SourceItemBody } from "../item.js";
import { GitHubImportError } from "./client.js";

/** A repo as GitHub names it: `owner/name`, in the case GitHub gives. */
export type GitHubRepo = { owner: string; name: string };

/** Where an import runs, for the event's `via`. */
export type ImportPlace = SourceItemBody["via"];

// GitHub's rules: an owner is letters, digits, and single dashes, up to 39;
// a repo name is letters, digits, dots, dashes, and underscores, up to 100.
const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?";
const NAME = "[A-Za-z0-9._-]{1,100}";
const REPO_URL = new RegExp(
  `^(?:https://(?:www\\.)?github\\.com/)?(${OWNER})/(${NAME}?)(?:\\.git)?/?$`,
);

/**
 * The repo a URL such as `https://github.com/owner/repo` names, or
 * `owner/repo`. Throws GitHubImportError for anything else.
 */
export function parseGitHubRepo(text: string): GitHubRepo {
  const match = REPO_URL.exec(text.trim());
  const owner = match?.[1];
  const name = match?.[2];
  if (owner === undefined || name === undefined || name === "" || /^\.+$/.test(name)) {
    throw new GitHubImportError(
      "invalid-repo",
      "Enter a GitHub repo as https://github.com/owner/repo.",
    );
  }
  return { owner, name };
}

/** `owner/name`. */
export function repoFullName(repo: GitHubRepo): string {
  return `${repo.owner}/${repo.name}`;
}

/** A Projects (v2) board as its URL names it: an organization's or a user's, by number. */
export type GitHubProjectRef = { scope: "orgs" | "users"; login: string; number: number };

const PROJECT_URL = new RegExp(
  `^https://github\\.com/(orgs|users)/(${OWNER})/projects/(\\d{1,9})/?$`,
);

/** The board a URL such as `https://github.com/orgs/acme/projects/3` names. */
export function parseGitHubProjectUrl(text: string): GitHubProjectRef {
  const match = PROJECT_URL.exec(text.trim());
  if (match === null) {
    throw new GitHubImportError(
      "invalid-project",
      "Enter a project as https://github.com/orgs/<org>/projects/<number> or https://github.com/users/<user>/projects/<number>.",
    );
  }
  return {
    scope: match[1] as "orgs" | "users",
    login: match[2] as string,
    number: Number(match[3]),
  };
}

// The shapes of an answer, checked field by field.
type Json = Record<string, unknown>;

function object(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidAnswer();
  }
  return value as Json;
}

/** The items of an answer that must be a list. */
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw invalidAnswer();
  }
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string") {
    throw invalidAnswer();
  }
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function positiveInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalidAnswer();
  }
  return value;
}

function invalidAnswer(): GitHubImportError {
  return new GitHubImportError("invalid-response", "GitHub sent an answer the import can't read.");
}

/**
 * A GitHub time as the event holds it: GitHub's own `...Z` text when it is
 * whole seconds in UTC, as it always is, so every importer writes the same.
 */
export function githubTime(value: unknown): string {
  const text = string(value);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text) && !Number.isNaN(Date.parse(text))) {
    return text;
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) {
    throw invalidAnswer();
  }
  return new Date(ms).toISOString();
}

/** The later of two times, as `githubTime` writes them. */
export function laterTime(a: string, b: string): string {
  return Date.parse(b) > Date.parse(a) ? b : a;
}

// Text that is not blank, or nothing.
function excerptOf(text: string | null): { excerpt?: string } {
  return text === null || text.trim() === "" ? {} : { excerpt: text.trim() };
}

function fieldsOf(fields: Record<string, string>): { fields?: Record<string, string> } {
  return Object.keys(fields).length === 0 ? {} : { fields };
}

/** The repo's own data the mappers need: its name in GitHub's case, and its default branch. */
export type RepoInfo = { fullName: string; defaultBranch: string };

/** The repo answer of `GET /repos/{owner}/{repo}`. */
export function mapRepo(answer: unknown): RepoInfo {
  const repo = object(answer);
  const fullName = string(repo.full_name);
  // Exactly `owner/name`, so every path and ID built from it is one repo's.
  if (repoFullName(parseGitHubRepo(fullName)) !== fullName) {
    throw invalidAnswer();
  }
  return { fullName, defaultBranch: string(repo.default_branch) };
}

/** An issue's or PR's external ID: `owner/repo#123`. */
export function issueExternalId(fullName: string, number: number): string {
  return `${fullName}#${number}`;
}

/** A milestone's external ID: `owner/repo/milestone/4`. */
export function milestoneExternalId(fullName: string, number: number): string {
  return `${fullName}/milestone/${number}`;
}

/** A repo doc's external ID: `owner/repo/doc/docs/adr/0003.md`. */
export function docExternalId(fullName: string, path: string): string {
  return `${fullName}/doc/${path}`;
}

/** A draft item's external ID on a Projects board: `project/<node id>/item/<node id>`. */
export function projectItemExternalId(project: string, item: string): string {
  return `project/${project}/item/${item}`;
}

// GitHub's closing keywords, then `#12`, `owner/repo#12`, or an issue URL.
const CLOSING_REF =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/issues\/|([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)?#)(\d{1,9})\b/gi;

/** The external IDs of the issues a PR body says it closes, as GitHub reads its keywords. */
export function closingRefs(fullName: string, body: string | null, self: string): string[] {
  if (body === null) {
    return [];
  }
  const refs = new Set<string>();
  for (const match of body.matchAll(CLOSING_REF)) {
    const repo = match[1] ?? match[2] ?? fullName;
    const ref = issueExternalId(repo, Number(match[3]));
    if (ref !== self) {
      refs.add(ref);
    }
  }
  return [...refs].slice(0, MAX_SOURCE_LINKS);
}

/** An issue or PR from `GET /repos/{o}/{r}/issues`, as the mappers read it. */
export type GitHubIssue = {
  number: number;
  pull: boolean;
  externalId: string;
  updatedAt: string;
};

/** The few fields the import needs before it maps an issue. */
export function issueHeader(fullName: string, answer: unknown): GitHubIssue {
  const issue = object(answer);
  const number = positiveInt(issue.number);
  return {
    number,
    pull: issue.pull_request !== undefined && issue.pull_request !== null,
    externalId: issueExternalId(fullName, number),
    updatedAt: githubTime(issue.updated_at),
  };
}

/** What a PR's reviews add: who approved, and who asked for changes. */
export type ReviewSummary = string | null;

/**
 * A summary of a PR's reviews from `GET /pulls/{n}/reviews`: each
 * reviewer's latest approving or change-requesting review, such as
 * "approved by ana; changes requested by bo". Null when there is none.
 */
export function mapReviews(answers: unknown[]): ReviewSummary {
  const latest = new Map<string, string>();
  for (const answer of answers) {
    const review = object(answer);
    const login = optionalString(object(review.user ?? {}).login);
    const state = optionalString(review.state);
    if (login !== null && (state === "APPROVED" || state === "CHANGES_REQUESTED")) {
      latest.set(login, state);
    }
    if (login !== null && state === "DISMISSED") {
      latest.delete(login);
    }
  }
  const approved = [...latest].filter(([, state]) => state === "APPROVED").map(([login]) => login);
  const changes = [...latest]
    .filter(([, state]) => state === "CHANGES_REQUESTED")
    .map(([login]) => login);
  const parts = [
    ...(approved.length > 0 ? [`approved by ${approved.join(FIELD_LIST_SEPARATOR)}`] : []),
    ...(changes.length > 0 ? [`changes requested by ${changes.join(FIELD_LIST_SEPARATOR)}`] : []),
  ];
  return parts.length === 0 ? null : parts.join("; ");
}

/** The Projects (v2) fields of an issue or PR on a board, put on the issue's own item. */
export type ProjectFields = {
  /** The board's status column, such as "In progress", or null. */
  column: string | null;
  /** The item's other fields: iteration, and custom single-select, text, date, and number fields. */
  fields: Record<string, string>;
  /** When the board item last changed. */
  updatedAt: string;
};

/** The normalized status of a board column, by its usual words. */
export function columnStatus(column: string): "open" | "doing" | "done" {
  if (/\b(?:done|complete[d]?|shipped|finished|closed)\b/i.test(column)) {
    return "done";
  }
  if (/\b(?:progress|doing|review|active|started|working)\b/i.test(column)) {
    return "doing";
  }
  return "open";
}

/** An issue or PR from the issues list (or `GET /issues/{n}`) as one item. */
export function mapIssue(
  fullName: string,
  answer: unknown,
  extra: { reviews: ReviewSummary; project: ProjectFields | null; via: ImportPlace },
): SourceItemBody {
  const issue = object(answer);
  const header = issueHeader(fullName, answer);
  const closed = string(issue.state) === "closed";
  const body = optionalString(issue.body);
  let status: SourceItemBody["status"];
  let state: string;
  if (header.pull) {
    const merged = optionalString(object(issue.pull_request).merged_at) !== null;
    status = merged ? "done" : closed ? "closed" : "open";
    state = merged ? "merged" : closed ? "closed" : issue.draft === true ? "draft" : "open";
  } else {
    const reason = optionalString(issue.state_reason);
    status = !closed
      ? "open"
      : reason === "not_planned" || reason === "duplicate"
        ? "closed"
        : "done";
    state = !closed
      ? "open"
      : reason === "not_planned"
        ? "not planned"
        : reason === "duplicate"
          ? "duplicate"
          : "closed";
  }
  const fields: Record<string, string> = {};
  const labels = list(issue.labels ?? [])
    .map((label) => (typeof label === "string" ? label : optionalString(object(label).name)))
    .filter((name): name is string => name !== null && name !== "");
  if (labels.length > 0) {
    fields[SOURCE_FIELDS.labels] = labels.join(FIELD_LIST_SEPARATOR);
  }
  const assignees = list(issue.assignees ?? [])
    .map((user) => optionalString(object(user).login))
    .filter((login): login is string => login !== null);
  if (assignees.length > 0) {
    fields[SOURCE_FIELDS.assignees] = assignees.join(FIELD_LIST_SEPARATOR);
  }
  if (extra.reviews !== null) {
    fields[SOURCE_FIELDS.reviews] = extra.reviews;
  }
  let updatedAt = header.updatedAt;
  if (extra.project !== null) {
    // The board's column is the item's status while the issue is open.
    if (extra.project.column !== null && !closed) {
      status = columnStatus(extra.project.column);
      state = cutText(extra.project.column, MAX_STATE_LENGTH);
    }
    for (const [name, value] of Object.entries(extra.project.fields)) {
      if (fields[name] === undefined && Object.keys(fields).length < MAX_SOURCE_FIELDS) {
        fields[name] = value;
      }
    }
    updatedAt = laterTime(updatedAt, extra.project.updatedAt);
  }
  const milestone =
    issue.milestone === null || issue.milestone === undefined ? null : object(issue.milestone);
  const links = header.pull ? closingRefs(fullName, body, header.externalId) : [];
  return {
    system: "github",
    externalId: header.externalId,
    type: header.pull ? "pull" : "issue",
    url: `https://github.com/${fullName}/${header.pull ? "pull" : "issues"}/${header.number}`,
    title: titleOf(optionalString(issue.title), `#${header.number}`),
    status,
    state,
    updatedAt,
    ...excerptOf(body),
    ...fieldsOf(fields),
    ...(milestone === null
      ? {}
      : { parent: milestoneExternalId(fullName, positiveInt(milestone.number)) }),
    ...(links.length === 0 ? {} : { links }),
    via: extra.via,
  };
}

function titleOf(title: string | null, fallback: string): string {
  return title === null || title.trim() === "" ? fallback : title;
}

/** A milestone from `GET /repos/{o}/{r}/milestones`. */
export function mapMilestone(fullName: string, answer: unknown, via: ImportPlace): SourceItemBody {
  const milestone = object(answer);
  const number = positiveInt(milestone.number);
  const closed = string(milestone.state) === "closed";
  const due = optionalString(milestone.due_on);
  const fields: Record<string, string> = {
    [SOURCE_FIELDS.open]: String(positiveInt(milestone.open_issues ?? 0)),
    [SOURCE_FIELDS.closed]: String(positiveInt(milestone.closed_issues ?? 0)),
  };
  if (due !== null && /^\d{4}-\d{2}-\d{2}/.test(due)) {
    fields[SOURCE_FIELDS.due] = due.slice(0, 10);
  }
  return {
    system: "github",
    externalId: milestoneExternalId(fullName, number),
    type: "milestone",
    url: `https://github.com/${fullName}/milestone/${number}`,
    title: titleOf(optionalString(milestone.title), `Milestone ${number}`),
    status: closed ? "done" : "open",
    state: closed ? "closed" : "open",
    updatedAt: githubTime(milestone.updated_at),
    ...excerptOf(optionalString(milestone.description)),
    fields,
    via,
  };
}

// The characters a doc path or branch may have to be part of an item's URL
// and external ID unchanged: no space, no percent sign, and nothing a URL
// reads as a query or fragment.
const PLAIN_PATH = /^[A-Za-z0-9._~!$&'()*+,;=:/-]+$/;

/** Whether a repo doc's path (or a branch) can be an item's URL as it is. */
export function isPlainPath(path: string): boolean {
  return (
    PLAIN_PATH.test(path) &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/**
 * Whether a repo file is one of the docs an import reads: the root
 * `README.md`, markdown under `docs/`, and the files under `adr/` and
 * `decisions/`, at any depth.
 */
export function isRepoDoc(path: string): boolean {
  if (/^readme\.md$/i.test(path)) {
    return true;
  }
  if (/^docs\/.+\.(?:md|markdown)$/i.test(path)) {
    return true;
  }
  return /^(?:adr|decisions)\/.+\.(?:md|markdown|txt|rst)$/i.test(path);
}

/** One file of the repo's tree that is a doc. */
export type TreeDoc = { path: string; sha: string; size: number };

/** The docs in a tree from `GET /git/trees/{branch}?recursive=1`, sorted by path. */
export function mapTree(answer: unknown): { docs: TreeDoc[]; truncated: boolean } {
  const tree = object(answer);
  const docs: TreeDoc[] = [];
  for (const entry of list(tree.tree)) {
    const file = object(entry);
    if (file.type !== "blob") {
      continue;
    }
    const path = string(file.path);
    if (isRepoDoc(path)) {
      docs.push({ path, sha: string(file.sha), size: positiveInt(file.size ?? 0) });
    }
  }
  docs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { docs, truncated: tree.truncated === true };
}

/** A blob's text from `GET /git/blobs/{sha}`, which GitHub sends as base64. */
export function blobText(answer: unknown): string {
  const blob = object(answer);
  if (blob.encoding !== "base64") {
    throw invalidAnswer();
  }
  let binary: string;
  try {
    binary = atob(string(blob.content).replace(/\s/g, ""));
  } catch {
    throw invalidAnswer();
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** The time of the latest commit from `GET /commits?path=...&per_page=1`, or null for none. */
export function latestCommitTime(answer: unknown): string | null {
  const [commit] = list(answer);
  if (commit === undefined) {
    return null;
  }
  const committer = object(object(object(commit).commit).committer);
  return githubTime(committer.date);
}

/** A repo doc's page on github.com, on the default branch. */
export function docUrl(info: RepoInfo, path: string): string {
  return `https://github.com/${info.fullName}/blob/${info.defaultBranch}/${path}`;
}

/** A repo doc as one item: its first heading as the title, its text as the excerpt. */
export function mapDoc(
  info: RepoInfo,
  path: string,
  text: string,
  updatedAt: string,
  via: ImportPlace,
): SourceItemBody {
  const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(text)?.[1];
  return {
    system: "github",
    externalId: docExternalId(info.fullName, path),
    type: "doc",
    url: docUrl(info, path),
    title: titleOf(heading ?? null, path.split("/").at(-1) ?? path),
    status: "open",
    updatedAt,
    ...excerptOf(text),
    via,
  };
}

/** A Projects board: its node ID, title, and page. */
export type ProjectBoard = { id: string; title: string; url: string };

/** One board item, as the import reads it from GraphQL. */
export type BoardItem =
  | { kind: "linked"; externalId: string; repo: string; number: number; project: ProjectFields }
  | { kind: "draft"; body: SourceItemBody }
  | { kind: "other" };

// The board's built-in fields that the issue itself already holds, or that are not a value.
const BUILT_IN_FIELDS = new Set(
  [
    "title",
    "status",
    "assignees",
    "labels",
    "milestone",
    "repository",
    "linked pull requests",
    "reviewers",
    "parent issue",
    "sub-issues progress",
    ...Object.values(SOURCE_FIELDS),
  ].map((name) => name.toLowerCase()),
);

/** The board's page, as GraphQL gives it: https on github.com, or null. */
export function boardUrl(value: unknown): string | null {
  const url = optionalString(value);
  return url !== null && PROJECT_URL.test(url) ? url.replace(/\/$/, "") : null;
}

/** One item of `node(id).items` on a board. */
export function mapBoardItem(board: ProjectBoard, answer: unknown, via: ImportPlace): BoardItem {
  const item = object(answer);
  if (item.isArchived === true) {
    return { kind: "other" };
  }
  const id = string(item.id);
  const updatedAt = githubTime(item.updatedAt);
  let column: string | null = null;
  const fields: Record<string, string> = {};
  const values = object(item.fieldValues ?? { nodes: [] });
  for (const node of list(values.nodes ?? [])) {
    if (node === null) {
      continue;
    }
    const value = object(node);
    const field = optionalString(object(value.field ?? {}).name);
    if (field === null) {
      continue;
    }
    const text =
      optionalString(value.name) ??
      optionalString(value.text) ??
      optionalString(value.title) ??
      optionalString(value.date) ??
      (typeof value.number === "number" ? String(value.number) : null);
    if (text === null) {
      continue;
    }
    if (field.toLowerCase() === "status") {
      column = text;
    } else if (value.__typename === "ProjectV2ItemFieldIterationValue") {
      fields[SOURCE_FIELDS.iteration] = text;
    } else if (
      !BUILT_IN_FIELDS.has(field.toLowerCase()) &&
      // One place stays for the board's name.
      Object.keys(fields).length < MAX_SOURCE_FIELDS - 1
    ) {
      fields[cutText(field, MAX_FIELD_NAME_LENGTH)] = text;
    }
  }
  fields[SOURCE_FIELDS.project] = board.title;
  const content = item.content === null || item.content === undefined ? null : object(item.content);
  const type = content === null ? null : optionalString(content.__typename);
  if (content !== null && (type === "Issue" || type === "PullRequest")) {
    const repo = string(object(content.repository).nameWithOwner);
    const number = positiveInt(content.number);
    return {
      kind: "linked",
      externalId: issueExternalId(repo, number),
      repo,
      number,
      project: { column, fields, updatedAt },
    };
  }
  if (content !== null && type === "DraftIssue") {
    return {
      kind: "draft",
      body: {
        system: "github",
        externalId: projectItemExternalId(board.id, id),
        type: "project-item",
        url: board.url,
        title: titleOf(optionalString(content.title), "Draft item"),
        status: column === null ? "open" : columnStatus(column),
        ...(column === null ? {} : { state: cutText(column, MAX_STATE_LENGTH) }),
        updatedAt,
        ...excerptOf(optionalString(content.body)),
        fields,
        via,
      },
    };
  }
  return { kind: "other" };
}
