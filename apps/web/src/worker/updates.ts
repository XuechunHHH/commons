// The browser's side of proposed updates (LLD-12): the rows the Updates tab
// shows, where this browser keeps its GitHub write token, and the limit on
// how often it sends. Nothing here sends: the service sends an approved
// GitHub update with core's `sendGitHubUpdate`, and a Notion update waits
// for a computer with the Notion connector.

import type { Projector } from "@commons/core";
import { MAX_UPDATE_SENDS_PER_MINUTE, updateProposalRows } from "@commons/core/sources";
import type { Person, UpdateRowView } from "../shared/protocol";
import { itemNumber } from "./board";

/**
 * The prefix of the secret a project's GitHub write token is stored under.
 * It is apart from the read tokens, and labeled "write".
 */
export const GITHUB_WRITE_TOKEN_SECRET_PREFIX = "github-write-token:";

/** The secret one project's GitHub write token is stored under. */
export function githubWriteTokenSecret(project: string): string {
  return `${GITHUB_WRITE_TOKEN_SECRET_PREFIX}${project}`;
}

/** One minute, the window MAX_UPDATE_SENDS_PER_MINUTE counts in. */
export const SEND_WINDOW_MS = 60_000;

/** Counts this device's sends, so it makes at most MAX_UPDATE_SENDS_PER_MINUTE a minute. */
export class SendLimiter {
  readonly #sent: number[] = [];

  /** Takes one send if the last minute has room, and says whether it did. */
  take(now: number): boolean {
    while (this.#sent.length > 0 && (this.#sent[0] ?? 0) <= now - SEND_WINDOW_MS) {
      this.#sent.shift();
    }
    if (this.#sent.length >= MAX_UPDATE_SENDS_PER_MINUTE) {
      return false;
    }
    this.#sent.push(now);
    return true;
  }
}

/** A GitHub comment's page, when `detail` is exactly one on github.com. */
export function githubCommentUrl(detail: string | null): string | null {
  if (detail === null) {
    return null;
  }
  try {
    const url = new URL(detail);
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      url.username === "" &&
      url.password === "" &&
      url.href === detail
      ? detail
      : null;
  } catch {
    return null;
  }
}

/** Every proposal, newest first, as the Updates tab shows it. */
export async function updateRows(
  projector: Projector,
  person: (member: string) => Person,
): Promise<UpdateRowView[]> {
  return (await updateProposalRows(projector)).map(
    ({ proposal, item, ref, systemName, changes }) => {
      const comment = proposal.change.find((change) => change.op === "comment");
      return {
        id: proposal.id,
        target: proposal.target,
        system: proposal.system,
        systemName,
        ref,
        title: item?.title ?? ref,
        url: item?.url ?? null,
        number: item === null ? null : itemNumber(item),
        type: item?.type ?? null,
        // The comment shows in full on its own, so only the state change is a line here.
        changes: changes.filter((_, index) => proposal.change[index]?.op !== "comment"),
        comment: comment?.op === "comment" ? comment.text : null,
        reason: proposal.reason,
        proposedBy: person(proposal.author),
        agent: proposal.agent,
        at: proposal.at,
        state: proposal.state,
        decision: proposal.decision,
        decidedBy: proposal.decidedBy === null ? null : person(proposal.decidedBy),
        detail: proposal.state === "sent" ? null : proposal.detail,
        commentUrl: proposal.state === "sent" ? githubCommentUrl(proposal.detail) : null,
      };
    },
  );
}
