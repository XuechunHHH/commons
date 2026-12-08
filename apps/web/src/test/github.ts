// A hand-written fake of the few GitHub API answers a small repo needs, for
// the worker's and the Settings screen's tests. No real data.

import { GITHUB_API_ORIGIN } from "@commons/core/sources/github";

/** The fake repo. */
export const REPO = "acme-labs/widgets";

/** One request the fake saw. */
export type Seen = { url: string; authorization: string | null };

/** A fake API as a fetch function, and the requests it saw. `hang` never answers until aborted. */
export function fakeGitHub(options: { hang?: boolean } = {}) {
  const seen: Seen[] = [];
  const answers: Record<string, unknown> = {
    [`/repos/${REPO}`]: { full_name: REPO, default_branch: "main" },
    [`/repos/${REPO}/milestones?state=all&per_page=100`]: [
      {
        number: 1,
        title: "Beta",
        state: "open",
        open_issues: 1,
        closed_issues: 0,
        due_on: "2026-12-20T00:00:00Z",
        updated_at: "2026-11-30T09:00:00Z",
      },
    ],
    [`/repos/${REPO}/issues?state=all&sort=updated&direction=asc&per_page=100`]: [
      {
        number: 4,
        title: "Widgets crash on resize",
        state: "open",
        body: "Steps to reproduce.",
        labels: [{ name: "bug" }],
        assignees: [],
        milestone: { number: 1 },
        updated_at: "2026-12-01T10:00:00Z",
      },
    ],
    [`/repos/${REPO}/git/trees/main?recursive=1`]: { truncated: false, tree: [] },
  };
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    seen.push({ url, authorization: headers.get("authorization") });
    const parsed = new URL(url);
    if (options.hang === true) {
      return new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    }
    parsed.searchParams.delete("since");
    const body =
      parsed.origin === GITHUB_API_ORIGIN
        ? answers[`${parsed.pathname}${parsed.search}`]
        : undefined;
    return new Response(JSON.stringify(body ?? { message: "Not Found" }), {
      status: body === undefined ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { seen, fetch };
}
