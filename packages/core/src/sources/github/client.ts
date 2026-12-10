// The requests a GitHub import makes (LLD-10): every one to one API origin,
// with the token only there, counted against the import's request budget,
// waiting out GitHub's rate limits, and stopping when the import is cancelled.

import { type ImportBudget, type ImportUsage, reachedBudget } from "../budgets.js";

/** The one origin a GitHub import calls. The token is sent here and nowhere else. */
export const GITHUB_API_ORIGIN = "https://api.github.com";

/** The REST API version every request asks for. */
export const GITHUB_API_VERSION = "2022-11-28";

/** The longest GitHub token the connector accepts. */
export const MAX_GITHUB_TOKEN_LENGTH = 255;

/** The longest wait for a rate limit an import sits out. A longer one stops it. */
export const MAX_RATE_LIMIT_WAIT_MS = 65 * 60 * 1000;

/** How often one request is retried after a rate limit before the import stops. */
export const MAX_RATE_LIMIT_RETRIES = 5;

/** The largest response body the connector reads, in bytes. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

// The wait when GitHub says to wait but not for how long, as its docs advise
// for a secondary rate limit.
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;

/** Why an import failed, so the caller can word it. */
export type GitHubErrorCode =
  | "classic-token"
  | "invalid-token"
  | "invalid-repo"
  | "invalid-project"
  | "unauthorized"
  | "not-found"
  | "rate-limited"
  | "network"
  | "http"
  | "invalid-response";

/**
 * An import problem. The message names what to do and never holds the
 * token or a response body, so it is safe to show and log.
 */
export class GitHubImportError extends Error {
  override readonly name = "GitHubImportError";
  readonly code: GitHubErrorCode;
  /** The HTTP status GitHub answered, when it answered with an error. */
  readonly status: number | undefined;

  constructor(code: GitHubErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Thrown inside an import when a budget is reached or the import is cancelled. */
export class ImportStopped extends Error {
  override readonly name = "ImportStopped";
  readonly reason: ImportBudget | "cancelled";

  constructor(reason: ImportBudget | "cancelled") {
    super(`the import stopped: ${reason}`);
    this.reason = reason;
  }
}

/** The `fetch` an import uses: the global one, or a test's. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Waits `ms`, or rejects with ImportStopped once `signal` aborts. */
export type Sleep = (ms: number, signal: AbortSignal | undefined) => Promise<void>;

/** The wait for a timer, stopped early by `signal`. */
export const sleepFor: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new ImportStopped("cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new ImportStopped("cancelled"));
    };
    signal?.addEventListener("abort", stop, { once: true });
  });

/**
 * Checks a token before any request. A classic token (`ghp_`, or the older
 * 40 hex digits) is refused, because it can't be limited to read access: use
 * a fine-grained token with read-only permissions. Returns the token.
 */
export function checkGitHubToken(token: string): string {
  if (token.startsWith("gho_")) {
    throw new GitHubImportError(
      "classic-token",
      "This is a GitHub OAuth token, which can't be limited to one repo or to reading. Make a fine-grained token with read-only access to Metadata, Issues, Pull requests, Contents, and Projects.",
    );
  }
  if (token.startsWith("ghp_") || /^[0-9a-f]{40}$/.test(token)) {
    throw new GitHubImportError(
      "classic-token",
      "This is a classic GitHub token, which can't be limited to reading. Make a fine-grained token with read-only access to Metadata, Issues, Pull requests, Contents, and Projects.",
    );
  }
  if (token.length > MAX_GITHUB_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token)) {
    throw new GitHubImportError(
      "invalid-token",
      "A GitHub token has only letters, digits, and underscores, with no spaces. Copy it again from GitHub.",
    );
  }
  return token;
}

/** The prefix of every fine-grained personal access token. */
export const FINE_GRAINED_TOKEN_PREFIX = "github_pat_";

/**
 * Checks a write token (LLD-12) before any request: only a fine-grained
 * token, limited to chosen repos, may write. A classic, OAuth, or any other
 * kind is refused. Returns the token.
 */
export function checkGitHubWriteToken(token: string): string {
  checkGitHubToken(token);
  if (!token.startsWith(FINE_GRAINED_TOKEN_PREFIX)) {
    throw new GitHubImportError(
      "classic-token",
      "Only a fine-grained GitHub token can send updates. Make one for the chosen repos, with Issues set to read and write, and Metadata read.",
    );
  }
  return token;
}

/** One answer from the API. */
export type GitHubResponse = { body: unknown; next: string | null };

/** What the client tells the import while it waits for a rate limit. */
export type WaitListener = (until: number) => void;

/** The settings of one import's client. */
export type GitHubClientOptions = {
  origin: string;
  token: string | null;
  fetch: Fetch;
  usage: ImportUsage;
  signal: AbortSignal | undefined;
  sleep: Sleep;
  now: () => number;
  onWait: WaitListener;
};

/**
 * The requests of one import. It refuses any URL off its origin, so a
 * `Link` header can't send the token elsewhere, and redirects are errors.
 */
export class GitHubClient {
  readonly #options: GitHubClientOptions;
  // A rate limit reached on a successful response: the next request waits until then.
  #pausedUntil = 0;

  constructor(options: GitHubClientOptions) {
    this.#options = options;
  }

  /** Whether the import sends a token. */
  get hasToken(): boolean {
    return this.#options.token !== null;
  }

  /** GETs a REST path such as `/repos/o/r`, or a `next` URL a previous answer gave. */
  get(pathOrUrl: string): Promise<GitHubResponse> {
    return this.#request(pathOrUrl, { method: "GET" });
  }

  /** Sends a JSON body with POST or PATCH to a REST path such as `/repos/o/r/issues/1`. */
  write(method: "POST" | "PATCH", path: string, body: unknown): Promise<GitHubResponse> {
    return this.#request(path, {
      method,
      body: JSON.stringify(body),
      contentType: "application/json",
    });
  }

  /** Runs a GraphQL query. GitHub's GraphQL API always needs a token. */
  async graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const { body } = await this.#request("/graphql", {
      method: "POST",
      body: JSON.stringify({ query, variables }),
      contentType: "application/json",
    });
    const answer = body as { data?: unknown; errors?: { type?: unknown }[] } | null;
    if (answer === null || typeof answer !== "object") {
      throw invalidResponse();
    }
    if (Array.isArray(answer.errors) && answer.errors.length > 0) {
      const type = answer.errors[0]?.type;
      throw type === "NOT_FOUND"
        ? new GitHubImportError(
            "not-found",
            "GitHub has no such project, or the token can't see it.",
          )
        : type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES"
          ? new GitHubImportError(
              "unauthorized",
              "The token can't read this project. Give it read access to Projects.",
            )
          : new GitHubImportError("http", "GitHub refused the Projects query.");
    }
    return answer.data;
  }

  #url(pathOrUrl: string): string {
    let url: URL;
    try {
      url = new URL(pathOrUrl, this.#options.origin);
    } catch {
      throw invalidResponse();
    }
    // Only the import's own origin: a `next` link elsewhere would get the token.
    if (url.origin !== this.#options.origin || url.username !== "" || url.password !== "") {
      throw invalidResponse();
    }
    return url.href;
  }

  async #request(
    pathOrUrl: string,
    request: { method: "GET" | "POST" | "PATCH"; body?: string; contentType?: string },
  ): Promise<GitHubResponse> {
    const url = this.#url(pathOrUrl);
    const { signal, usage, now } = this.#options;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted === true) {
        throw new ImportStopped("cancelled");
      }
      if (this.#pausedUntil > now()) {
        await this.#wait(this.#pausedUntil);
      }
      const budget = reachedBudget(usage);
      if (budget === "requests") {
        throw new ImportStopped(budget);
      }
      usage.requests += 1;
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
      };
      if (this.#options.token !== null) {
        headers.Authorization = `Bearer ${this.#options.token}`;
      }
      if (request.contentType !== undefined) {
        headers["Content-Type"] = request.contentType;
      }
      let response: Response;
      try {
        response = await this.#options.fetch(url, {
          method: request.method,
          headers,
          ...(request.body === undefined ? {} : { body: request.body }),
          // A redirect is an error, so the request never leaves the origin.
          redirect: "error",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          ...(signal === undefined ? {} : { signal }),
        });
      } catch {
        if (isAborted(signal)) {
          throw new ImportStopped("cancelled");
        }
        throw new GitHubImportError(
          "network",
          "GitHub couldn't be reached, or it redirected the request. If the repo was renamed or moved, use its current URL.",
        );
      }
      const wait = this.#rateLimitWait(response);
      if (wait !== null) {
        await discard(response);
        if (attempt >= MAX_RATE_LIMIT_RETRIES || wait - now() > MAX_RATE_LIMIT_WAIT_MS) {
          throw new GitHubImportError(
            "rate-limited",
            `GitHub's rate limit stopped the import. Try again after ${new Date(wait).toISOString()}${this.hasToken ? "" : ", or add a token, which GitHub allows more requests"}.`,
          );
        }
        await this.#wait(wait);
        continue;
      }
      if (!response.ok) {
        await discard(response);
        throw statusError(response.status, this.hasToken);
      }
      if (response.headers.get("x-ratelimit-remaining") === "0") {
        this.#pausedUntil = resetTime(response, now());
      }
      let body: unknown;
      try {
        body = await readJson(response);
      } catch (error) {
        // A cancel or a dropped connection while the body arrives.
        if (isAborted(signal)) {
          throw new ImportStopped("cancelled");
        }
        throw error instanceof GitHubImportError
          ? error
          : new GitHubImportError("network", "The connection to GitHub dropped. Import again.");
      }
      return { body, next: nextLink(response.headers.get("link")) };
    }
  }

  // When a rate-limited response says to try again, or null when it is not one.
  #rateLimitWait(response: Response): number | null {
    const status = response.status;
    if (status !== 429 && status !== 403) {
      return null;
    }
    const retryAfter = response.headers.get("retry-after");
    const now = this.#options.now();
    if (retryAfter !== null && /^\d{1,7}$/.test(retryAfter.trim())) {
      return now + Number(retryAfter.trim()) * 1000;
    }
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      return resetTime(response, now);
    }
    // A 429 without a time is still a rate limit; a 403 without one is a refusal.
    return status === 429 ? now + DEFAULT_RATE_LIMIT_WAIT_MS : null;
  }

  async #wait(until: number): Promise<void> {
    const ms = Math.max(0, until - this.#options.now());
    this.#options.onWait(until);
    await this.#options.sleep(ms, this.#options.signal);
  }
}

// A function, so a check after an await isn't narrowed by the one before it.
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

// `x-ratelimit-reset` is in seconds since the epoch.
function resetTime(response: Response, now: number): number {
  const reset = response.headers.get("x-ratelimit-reset");
  if (reset !== null && /^\d{1,12}$/.test(reset.trim())) {
    return Math.max(now, Number(reset.trim()) * 1000);
  }
  return now + DEFAULT_RATE_LIMIT_WAIT_MS;
}

function invalidResponse(): GitHubImportError {
  return new GitHubImportError("invalid-response", "GitHub sent an answer the import can't read.");
}

function statusError(status: number, hasToken: boolean): GitHubImportError {
  if (status === 401) {
    return new GitHubImportError(
      "unauthorized",
      "GitHub refused the token. It may have expired: make a new fine-grained token.",
      status,
    );
  }
  if (status === 403) {
    return new GitHubImportError(
      "unauthorized",
      "GitHub refused the request. Give the token read access to this repo's Metadata, Issues, Pull requests, and Contents.",
      status,
    );
  }
  if (status === 404) {
    return new GitHubImportError(
      "not-found",
      hasToken
        ? "GitHub has no such repo, or the token can't see it."
        : "GitHub has no such public repo. For a private repo, add a token.",
      status,
    );
  }
  return new GitHubImportError("http", `GitHub answered with status ${status}.`, status);
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to free.
  }
}

// The body as JSON, read up to MAX_RESPONSE_BYTES.
async function readJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > MAX_RESPONSE_BYTES) {
    await discard(response);
    throw invalidResponse();
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw invalidResponse();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw invalidResponse();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalidResponse();
  }
}

// The `rel="next"` URL of a `Link` header, or null.
function nextLink(header: string | null): string | null {
  if (header === null) {
    return null;
  }
  for (const part of header.split(",")) {
    const match = /^\s*<([^>]*)>\s*;\s*rel="next"\s*$/.exec(part);
    if (match !== null) {
      return match[1] as string;
    }
  }
  return null;
}
