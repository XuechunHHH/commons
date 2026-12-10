// The browser's side of sources (LLD-10): GitHub repos connected to a
// project on this device, each with its cursor in the registry and its
// token in the secret store (IndexedDB, encrypted with a key scripts can't
// export), never synced. The import itself is `importGitHub` from core.

import type { Fetch, GitHubImportResult } from "@commons/core/sources/github";
import type { SourceConnection, SourceImportSummary } from "../shared/protocol";
import type { SourceRecord } from "./registry";

/** How the worker reaches GitHub: the browser's fetch, which the worker's CSP limits. */
export type GitHubDeps = {
  fetch: Fetch;
  /**
   * The API origin updates are sent to, for tests only: a fake API on
   * 127.0.0.1. The browser always uses https://api.github.com.
   */
  apiOrigin?: string;
};

/** The prefix of the secret a source's token is stored under. */
export const GITHUB_TOKEN_SECRET_PREFIX = "github-token:";

/** The secret one project's token for one repo is stored under. GitHub names are case-insensitive. */
export function githubTokenSecret(project: string, repo: string): string {
  return `${GITHUB_TOKEN_SECRET_PREFIX}${project}:${repo.toLowerCase()}`;
}

/** Whether two repo names are the same repo. */
export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The key of one running import. */
export function importKey(project: string, repo: string): string {
  return `${project}\n${repo.toLowerCase()}`;
}

/** A source as the page sees it. */
export function connectionOf(
  record: SourceRecord,
  hasToken: boolean,
  running: boolean,
): SourceConnection {
  return {
    system: record.system,
    repo: record.repo,
    url: `https://github.com/${record.repo}`,
    hasToken,
    running,
    lastImport: record.lastImport,
  };
}

/** What an import did, as the registry keeps it. */
export function summaryOf(result: GitHubImportResult, at: number): SourceImportSummary {
  return {
    at,
    written: result.written,
    writtenByType: result.writtenByType,
    unchanged: result.unchanged,
    skipped: result.skipped,
    removedSecrets: result.removedSecrets,
    stopped:
      result.stopped === null
        ? null
        : { reason: result.stopped.reason, message: result.stopped.message },
    notes: result.notes,
  };
}
