// L1 tests: both senders refuse an update to the sample's made-up GitHub
// owner or Notion pages on the real API, and make no request. A test's own
// fake API origin still reaches the sender's requests.

import { describe, expect, it } from "vitest";
import type { UpdateProposalView } from "../projector.js";
import { GITHUB_API_ORIGIN } from "./github/client.js";
import { sendGitHubUpdate } from "./github/send.js";
import { NOTION_API_ORIGIN } from "./notion.js";
import {
  isSampleGitHubOwner,
  isSampleNotionId,
  SAMPLE_GITHUB_OWNER,
  SAMPLE_ITEM_REFUSAL,
  SAMPLE_NOTION_IDS,
} from "./sample.js";
import { sendNotionUpdate } from "./send.js";

const GITHUB_TOKEN = `github_pat_11FAKE0123456789_${"a".repeat(59)}`;
const NOTION_TOKEN = `ntn_${"b".repeat(46)}`;

function approved(
  system: UpdateProposalView["system"],
  externalId: string,
  change: UpdateProposalView["change"],
): UpdateProposalView {
  return {
    id: "1".repeat(64),
    target: "2".repeat(64),
    system,
    externalId,
    baseUpdatedAt: "2026-12-09T19:07:30Z",
    baseState: "open",
    change,
    because: [],
    reason: "A task is done",
    author: "me",
    agent: null,
    at: 0,
    hlc: "0",
    state: "approved",
    decision: "approved",
    decidedBy: "me",
    decidedAt: 0,
    detail: null,
    sentBy: null,
    sentAt: null,
  };
}

// A fetch that records each call and answers nothing useful.
function recordingFetch() {
  const calls: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response("{}", { status: 500 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

describe("updates to the sample's made-up items", () => {
  it("knows the sample's owner and Notion IDs, in any case and with or without dashes", () => {
    expect(isSampleGitHubOwner(SAMPLE_GITHUB_OWNER)).toBe(true);
    expect(isSampleGitHubOwner("Commons-Sample")).toBe(true);
    expect(isSampleGitHubOwner("commons-memory")).toBe(false);
    for (const id of Object.values(SAMPLE_NOTION_IDS)) {
      expect(isSampleNotionId(id)).toBe(true);
      expect(isSampleNotionId(id.replaceAll("-", "").toUpperCase())).toBe(true);
    }
    expect(isSampleNotionId("00000000-0000-4000-8000-000000000000")).toBe(false);
  });

  it("the GitHub sender refuses on the real API and makes no request", async () => {
    const { calls, fetch } = recordingFetch();
    for (const origin of [undefined, GITHUB_API_ORIGIN]) {
      const result = await sendGitHubUpdate({
        proposal: approved("github", `${SAMPLE_GITHUB_OWNER}/billing#15`, [
          { op: "set-state", to: "closed" },
          { op: "comment", text: "Done in Commons." },
        ]),
        item: null,
        token: GITHUB_TOKEN,
        fetch,
        recovering: false,
        ...(origin === undefined ? {} : { origin }),
      });
      expect(result).toEqual({ outcome: "failed", detail: SAMPLE_ITEM_REFUSAL });
    }
    expect(calls).toEqual([]);
  });

  it("the GitHub sender still calls a test's own API origin", async () => {
    const { calls, fetch } = recordingFetch();
    await sendGitHubUpdate({
      proposal: approved("github", `${SAMPLE_GITHUB_OWNER}/billing#15`, [
        { op: "set-state", to: "closed" },
      ]),
      item: null,
      token: GITHUB_TOKEN,
      fetch,
      recovering: false,
      origin: "http://127.0.0.1:9",
      sleep: async () => undefined,
    });
    expect(calls[0]).toBe(`http://127.0.0.1:9/repos/${SAMPLE_GITHUB_OWNER}/billing/issues/15`);
  });

  it("the Notion sender refuses on the real API and makes no request", async () => {
    const { calls, fetch } = recordingFetch();
    for (const apiOrigin of [undefined, NOTION_API_ORIGIN]) {
      const result = await sendNotionUpdate({
        proposal: approved("notion", SAMPLE_NOTION_IDS.tellFinance, [
          { op: "set-status", property: "Status", to: "Done" },
        ]),
        item: null,
        token: NOTION_TOKEN,
        fetch,
        recovering: false,
        ...(apiOrigin === undefined ? {} : { apiOrigin }),
      });
      expect(result).toEqual({ outcome: "failed", detail: SAMPLE_ITEM_REFUSAL });
    }
    expect(calls).toEqual([]);
  });
});
