// Interfaces for parts of Commons that other LLDs build, each with the one
// local implementation this build has. Every stub says plainly that the
// feature is not available: none of them pretends to work.
//
// - SyncClient and InviteService: LLD-04 (sync and the relay) with LLD-05's
//   invite bundles. No relay exists yet, so both report "unavailable".
// - SummarySource: LLD-08's stale current-state summaries. Core builds a
//   summary and checks it against the project, but staleness needs a summary
//   saved earlier, and nothing in the browser saves one yet.

import type { SyncStatus, Unavailable } from "../shared/protocol";

/** Why sync and invites are off in this build. */
export const RELAY_UNAVAILABLE =
  "Sync and invites need the relay, which isn't part of this build yet. Your projects stay on this device.";

/** The sync client the worker talks to. LLD-04 replaces the stub. */
export type SyncClient = {
  status(): SyncStatus;
  setPaused(paused: boolean): SyncStatus;
};

/** The stub: there is no relay to sync with. */
export const unavailableSync: SyncClient = {
  status: () => ({ state: "unavailable", reason: RELAY_UNAVAILABLE }),
  setPaused: () => ({ state: "unavailable", reason: RELAY_UNAVAILABLE }),
};

/** Invite links. LLD-04 and LLD-05 replace the stub. */
export type InviteService = {
  invite(project: string): Promise<Unavailable>;
  join(link: string): Promise<Unavailable>;
};

/** The stub: invites need the relay. */
export const unavailableInvites: InviteService = {
  invite: async () => ({ available: false, reason: RELAY_UNAVAILABLE }),
  join: async () => ({ available: false, reason: RELAY_UNAVAILABLE }),
};

/** Current-state summaries whose facts were superseded. A saved-summary store replaces the stub. */
export type SummarySource = {
  stale(project: string): Promise<{ summary: string; reason: string }[]>;
};

/** The stub: no saved summaries, so none is stale. */
export const noSummaries: SummarySource = { stale: async () => [] };
