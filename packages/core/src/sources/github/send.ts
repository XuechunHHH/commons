// The GitHub sender of an approved update (LLD-12), shared by the daemon and
// the browser worker. See `../send.ts` for what every sender does.

import { freshUsage } from "../budgets.js";
import { isSampleGitHubOwner, SAMPLE_ITEM_REFUSAL } from "../sample.js";
import {
  MAX_MARKER_PAGES,
  planSend,
  stateIsStale,
  UpdateNotApprovedError,
  type UpdateSendOptions,
  type UpdateSendResult,
} from "../send.js";
import { githubProposalMarker } from "../updates.js";
import {
  checkGitHubWriteToken,
  type Fetch,
  GITHUB_API_ORIGIN,
  GitHubClient,
  GitHubImportError,
  type Sleep,
  sleepFor,
} from "./client.js";
import { parseGitHubRepo } from "./map.js";

// `owner/repo#123`: an issue or PR's external ID.
const ISSUE_ID = /^([^/#\s]+\/[^/#\s]+)#([1-9][0-9]{0,9})$/;

type GitHubIssue = {
  state?: unknown;
  updated_at?: unknown;
  pull_request?: unknown;
};

/**
 * Sends one approved update to a GitHub issue or PR. Its requests, all to
 * the API origin with the write token, in order:
 *
 * - `GET /repos/{o}/{r}/issues/{n}`, the stale check;
 * - for a comment, `GET /repos/{o}/{r}/issues/{n}/comments?since=...` for
 *   the marker, then `POST /repos/{o}/{r}/issues/{n}/comments` with the
 *   text and the hidden marker;
 * - for a state change, `PATCH /repos/{o}/{r}/issues/{n}` with only
 *   `state`. A PR is never closed, reopened, or merged.
 *
 * GitHub's rate limits are waited out as an import waits them.
 */
export async function sendGitHubUpdate(
  options: UpdateSendOptions & { origin?: string; sleep?: Sleep },
): Promise<UpdateSendResult> {
  const plan = planSend(options.proposal);
  checkGitHubWriteToken(options.token);
  const { proposal, item } = options;
  if (proposal.system !== "github") {
    throw new UpdateNotApprovedError("not a GitHub update");
  }
  const match = ISSUE_ID.exec(proposal.externalId);
  let repo: string;
  let owner: string;
  try {
    const parsed = parseGitHubRepo(match?.[1] ?? "");
    repo = `${parsed.owner}/${parsed.name}`;
    owner = parsed.owner;
  } catch {
    return { outcome: "failed", detail: "Commons sends updates only to GitHub issues and PRs." };
  }
  const origin = options.origin ?? GITHUB_API_ORIGIN;
  // The sample's repo is made up and its owner unregistered: never on the real API.
  if (origin === GITHUB_API_ORIGIN && isSampleGitHubOwner(owner)) {
    return { outcome: "failed", detail: SAMPLE_ITEM_REFUSAL };
  }
  const path = `/repos/${repo}/issues/${match?.[2]}`;
  const now = options.now ?? Date.now;
  const client = new GitHubClient({
    origin,
    token: options.token,
    fetch: options.fetch,
    usage: freshUsage(),
    signal: options.signal,
    sleep: options.sleep ?? sleepFor,
    now,
    onWait: () => undefined,
  });
  try {
    let issue: GitHubIssue;
    try {
      issue = (await client.get(path)).body as GitHubIssue;
    } catch (error) {
      if (error instanceof GitHubImportError && (error.status === 404 || error.status === 410)) {
        return { outcome: "stale", detail: "The GitHub item is gone, or the token can't see it." };
      }
      throw error;
    }
    const isPull = issue.pull_request !== undefined || item?.type === "pull";
    const liveState = typeof issue.state === "string" ? issue.state : null;
    let setState: string | null = null;
    if (plan.state !== null) {
      if (plan.state.op !== "set-state" || isPull) {
        return {
          outcome: "failed",
          detail: "Commons never closes, reopens, or merges a pull request.",
        };
      }
      if (
        stateIsStale({
          proposal,
          liveState,
          target: plan.state.to,
          recovering: options.recovering,
        })
      ) {
        return { outcome: "stale", detail: "The issue's state changed since the proposal." };
      }
      setState = liveState === plan.state.to ? null : plan.state.to;
    }
    let detail: string | undefined;
    if (plan.comment !== null) {
      const marker = githubProposalMarker(proposal.id);
      const found = await findMarker(client, path, proposal.baseUpdatedAt, marker);
      detail = found?.url;
      if (found === null) {
        const posted = await client.write("POST", `${path}/comments`, {
          body: `${plan.comment}\n\n${marker}`,
        });
        detail = commentUrl(posted.body);
      }
    }
    if (setState !== null) {
      await client.write("PATCH", path, { state: setState });
    }
    return detail === undefined ? { outcome: "sent" } : { outcome: "sent", detail };
  } catch (error) {
    if (!(error instanceof GitHubImportError)) {
      throw error;
    }
    if (error.code === "rate-limited" || error.code === "network") {
      return { outcome: "retry", reason: "GitHub could not be reached, or asked to wait" };
    }
    if (error.status === 401) {
      return { outcome: "failed", detail: "GitHub refused the write token. It may have expired." };
    }
    if (error.status === 403 || error.status === 404) {
      return {
        outcome: "failed",
        detail:
          item?.type === "pull"
            ? "GitHub refused the comment. Commenting on a pull request needs the write token's Pull requests set to read and write."
            : "GitHub refused the change. The write token needs Issues set to read and write for this repo.",
      };
    }
    if (error.status !== undefined && error.status >= 400 && error.status < 500) {
      return { outcome: "failed", detail: `GitHub refused the change (status ${error.status}).` };
    }
    return { outcome: "retry", reason: "GitHub answered with an error" };
  }
}

// The comment's page, when GitHub's answer has one on github.com.
function commentUrl(body: unknown): string | undefined {
  const url = (body as { html_url?: unknown } | null)?.html_url;
  return typeof url === "string" && url.startsWith("https://github.com/") ? url : undefined;
}

// The comment on the item that ends with the marker, with its URL, or null.
// Only comments updated since the proposal's base can be this proposal's.
async function findMarker(
  client: GitHubClient,
  path: string,
  since: string,
  marker: string,
): Promise<{ url: string | undefined } | null> {
  let next: string | null = `${path}/comments?since=${encodeURIComponent(since)}&per_page=100`;
  for (let pages = 0; next !== null && pages < MAX_MARKER_PAGES; pages += 1) {
    const page = await client.get(next);
    for (const comment of Array.isArray(page.body) ? page.body : []) {
      const text = (comment as { body?: unknown }).body;
      if (typeof text === "string" && text.trimEnd().endsWith(marker)) {
        return { url: commentUrl(comment) };
      }
    }
    next = page.next;
  }
  return null;
}
