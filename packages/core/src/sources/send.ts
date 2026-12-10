// What every sender of an approved update shares (LLD-12), and the Notion
// sender. Each sender takes a `fetch`, so the daemon, the browser (GitHub
// only), and the tests share one implementation, and each makes only the
// requests its doc comment lists:
//
// 1. It reads the item again. An item that is gone, or whose state or
//    status changed since the proposal, is `stale`, and nothing is sent. A
//    comment-only proposal still sends when only other fields changed.
// 2. It lists the item's comments for the proposal's marker. A comment
//    with it means this proposal was sent already, by this device before a
//    crash or by a teammate's device whose UpdateSent has not arrived, so
//    it is not posted again.
// 3. It posts the comment, with the marker at its end.
// 4. It sets the state or status, only if the item is not there yet.
//
// A refusal by the system is `failed`. A network error, a rate limit, or a
// server error records nothing (`retry`), so the next refresh tries again.

import { MAX_UPDATE_COMMENT_LENGTH, type UpdateOutcome } from "../events.js";
import type { SourceItemView, UpdateChange, UpdateProposalView } from "../projector.js";
import { ImportStoppedError } from "./importer.js";
import { cutText } from "./item.js";
import {
  NOTION_API_ORIGIN,
  NotionClient,
  type NotionDataSource,
  NotionError,
  type NotionPage,
} from "./notion.js";
import { notionProposalMarker, scrubUpdateComment } from "./updates.js";

/** What one send did. `retry` records nothing: a later refresh sends it. */
export type UpdateSendResult =
  | { outcome: UpdateOutcome; detail?: string }
  | { outcome: "retry"; reason: string };

/** Thrown when a sender is asked to send a proposal a person has not approved. */
export class UpdateNotApprovedError extends Error {
  override readonly name = "UpdateNotApprovedError";
}

/** The most pages of comments a sender reads looking for the marker. */
export const MAX_MARKER_PAGES = 10;

/** What every sender is given. */
export type UpdateSendOptions = {
  proposal: UpdateProposalView;
  /** The item as the project has it now, or null when it is not visible. */
  item: SourceItemView | null;
  /** The write token. It goes to the system's API origin only. */
  token: string;
  fetch: typeof fetch;
  /**
   * True when this device claimed the proposal before and never recorded
   * an outcome: it may have crashed after a write, so a state already at
   * the proposal's target counts as its own write.
   */
  recovering: boolean;
  signal?: AbortSignal;
  now?: () => number;
};

/** The parts of a proposal a sender acts on, checked before any request. */
export type PlannedSend = {
  state: Exclude<UpdateChange, { op: "comment" }> | null;
  comment: string | null;
};

/**
 * Checks that `proposal` is approved and splits it into its state change
 * and its comment, scrubbed again. Throws UpdateNotApprovedError for any
 * other state, so a dismissed or still-proposed update is never sent.
 */
export function planSend(proposal: UpdateProposalView): PlannedSend {
  if (proposal.state !== "approved") {
    throw new UpdateNotApprovedError(`a ${proposal.state} update is not sent`);
  }
  let state: PlannedSend["state"] = null;
  let comment: string | null = null;
  for (const change of proposal.change) {
    if (change.op === "comment") {
      comment = cutText(scrubUpdateComment(change.text), MAX_UPDATE_COMMENT_LENGTH);
    } else {
      state = change;
    }
  }
  return { state, comment };
}

/**
 * Whether a state change is stale: the item moved since the proposal. The
 * base state is the project's state of the item when its version is still
 * the proposal's base, else unknown. A later version whose state is the
 * base state changed only other fields, so the change still holds.
 */
export function stateIsStale(options: {
  proposal: UpdateProposalView;
  item: SourceItemView | null;
  liveUpdatedAt: string;
  liveState: string | null;
  target: string;
  recovering: boolean;
}): boolean {
  const { proposal, item, liveUpdatedAt, liveState, target, recovering } = options;
  if (recovering && liveState === target) {
    return false;
  }
  if (Date.parse(liveUpdatedAt) <= Date.parse(proposal.baseUpdatedAt)) {
    return false;
  }
  const baseState = item !== null && item.updatedAt === proposal.baseUpdatedAt ? item.state : null;
  return baseState === null || liveState !== baseState;
}

/** The Notion page's status or select property a proposal sets, read from the page. */
function notionPropertyState(
  page: NotionPage,
  property: string,
): { type: "status" | "select"; name: string | null } | null {
  const value = page.properties?.[property];
  if (value?.type === "status") {
    return { type: "status", name: value.status?.name ?? null };
  }
  if (value?.type === "select") {
    return { type: "select", name: value.select?.name ?? null };
  }
  return null;
}

// The options of a data source's status or select property.
function propertyOptions(schema: NotionDataSource, property: string): string[] {
  const value = schema.properties?.[property] as
    | {
        type?: string;
        status?: { options?: { name?: string }[] };
        select?: { options?: { name?: string }[] };
      }
    | undefined;
  const options =
    value?.type === "status"
      ? value.status?.options
      : value?.type === "select"
        ? value.select?.options
        : [];
  return (options ?? []).map((option) => option.name ?? "").filter((name) => name !== "");
}

type NotionComment = { rich_text?: { plain_text?: unknown }[] };
type NotionList<T> = { results?: T[]; has_more?: boolean; next_cursor?: string | null };

/** The Notion write token's shape: an internal connection's secret. */
const NOTION_TOKEN = /^(ntn|secret)_[A-Za-z0-9]{20,200}$/;

/** Thrown before any request when a Notion write token has the wrong shape. */
export class UpdateTokenError extends Error {
  override readonly name = "UpdateTokenError";
}

/** Checks a Notion write token before any request. Returns it. */
export function checkNotionWriteToken(token: string): string {
  if (!NOTION_TOKEN.test(token)) {
    throw new UpdateTokenError(
      "A Notion write token is an internal connection's secret, starting with ntn_. Copy it again from Notion.",
    );
  }
  return token;
}

/**
 * Sends one approved update to a Notion row or page. Its requests, all to
 * the Notion API origin, in order:
 *
 * - `GET /v1/pages/{id}`, the stale check;
 * - for a status change, `GET /v1/data_sources/{id}` of the row's
 *   database, so the status is set only to an option it has (a select
 *   would otherwise gain a new one);
 * - for a comment, `GET /v1/comments?block_id={id}` for the marker, then
 *   `POST /v1/comments` with the text and the marker;
 * - for a status change, `PATCH /v1/pages/{id}` with only that property.
 */
export async function sendNotionUpdate(
  options: UpdateSendOptions & { apiOrigin?: string },
): Promise<UpdateSendResult> {
  const plan = planSend(options.proposal);
  checkNotionWriteToken(options.token);
  const { proposal, item } = options;
  if (proposal.system !== "notion") {
    throw new UpdateNotApprovedError("not a Notion update");
  }
  const id = proposal.externalId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    return { outcome: "failed", detail: "The proposal does not name a Notion page." };
  }
  const client = new NotionClient(
    {
      token: options.token,
      fetch: options.fetch,
      apiOrigin: options.apiOrigin ?? NOTION_API_ORIGIN,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
    { request: async () => undefined },
  );
  try {
    let page: NotionPage & { in_trash?: boolean; archived?: boolean };
    try {
      page = await client.call<NotionPage>("GET", `/v1/pages/${id}`);
    } catch (error) {
      if (error instanceof NotionError && error.kind === "notShared") {
        return {
          outcome: "stale",
          detail: "The Notion page is gone, or the connection can't see it.",
        };
      }
      throw error;
    }
    if (page.in_trash === true || page.archived === true) {
      return { outcome: "stale", detail: "The Notion page is in the trash." };
    }
    let setStatus: { property: string; to: string; type: "status" | "select" } | null = null;
    if (plan.state !== null) {
      if (plan.state.op !== "set-status" || item?.type === "page") {
        return { outcome: "failed", detail: "Commons sets the status of a Notion row only." };
      }
      const live = notionPropertyState(page, plan.state.property);
      if (live === null) {
        return {
          outcome: "failed",
          detail: `The row has no status or select property named "${cutText(plan.state.property, 64)}".`,
        };
      }
      if (
        stateIsStale({
          proposal,
          item,
          liveUpdatedAt: page.last_edited_time ?? proposal.baseUpdatedAt,
          liveState: live.name,
          target: plan.state.to,
          recovering: options.recovering,
        })
      ) {
        return { outcome: "stale", detail: "The row's status changed since the proposal." };
      }
      if (live.name !== plan.state.to) {
        const source =
          page.parent?.type === "data_source_id" ? page.parent.data_source_id : undefined;
        if (source === undefined || !/^[0-9a-f-]{32,36}$/.test(source)) {
          return { outcome: "failed", detail: "The row's database could not be read." };
        }
        const schema = await client.call<NotionDataSource>("GET", `/v1/data_sources/${source}`);
        if (!propertyOptions(schema, plan.state.property).includes(plan.state.to)) {
          return {
            outcome: "failed",
            detail: `The database has no option "${cutText(plan.state.to, 64)}". Commons never adds one.`,
          };
        }
        setStatus = { property: plan.state.property, to: plan.state.to, type: live.type };
      }
    }
    if (plan.comment !== null) {
      const marker = notionProposalMarker(proposal.id);
      if (!(await notionHasMarker(client, id, marker))) {
        await client.call("POST", "/v1/comments", {
          body: {
            parent: { page_id: id },
            rich_text: [
              { type: "text", text: { content: plan.comment } },
              { type: "text", text: { content: `\n\n${marker}` } },
            ],
          },
        });
      }
    }
    if (setStatus !== null) {
      await client.call("PATCH", `/v1/pages/${id}`, {
        body: {
          properties: {
            [setStatus.property]:
              setStatus.type === "status"
                ? { status: { name: setStatus.to } }
                : { select: { name: setStatus.to } },
          },
        },
      });
    }
    return { outcome: "sent" };
  } catch (error) {
    if (error instanceof ImportStoppedError) {
      return { outcome: "retry", reason: "Notion asked to wait" };
    }
    if (error instanceof NotionError) {
      if (error.kind === "unauthorized") {
        return { outcome: "failed", detail: "Notion refused the write token." };
      }
      if (error.kind === "notShared") {
        return {
          outcome: "failed",
          detail:
            "Notion refused the change. The write connection needs Update content and Insert comments, and access to the page.",
        };
      }
      if (error.status !== undefined && error.status >= 400 && error.status < 500) {
        return { outcome: "failed", detail: `Notion refused the change (status ${error.status}).` };
      }
      return { outcome: "retry", reason: "Notion could not be reached" };
    }
    throw error;
  }
}

async function notionHasMarker(
  client: NotionClient,
  page: string,
  marker: string,
): Promise<boolean> {
  let cursor: string | undefined;
  for (let pages = 0; pages < MAX_MARKER_PAGES; pages += 1) {
    const query: [string, string][] = [
      ["block_id", page],
      ["page_size", "100"],
    ];
    if (cursor !== undefined) {
      query.push(["start_cursor", cursor]);
    }
    const list = await client.call<NotionList<NotionComment>>("GET", "/v1/comments", { query });
    for (const comment of list.results ?? []) {
      const text = (comment.rich_text ?? [])
        .map((part) => (typeof part.plain_text === "string" ? part.plain_text : ""))
        .join("");
      if (text.trimEnd().endsWith(marker)) {
        return true;
      }
    }
    if (list.has_more !== true || typeof list.next_cursor !== "string") {
      return false;
    }
    cursor = list.next_cursor;
  }
  return false;
}
