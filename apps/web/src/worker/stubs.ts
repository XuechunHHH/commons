// Interfaces for parts of Commons that other LLDs build, each with the one
// local implementation this build has. Every stub says plainly that the
// feature is not available: none of them pretends to work.
//
// - SyncClient and InviteService: LLD-04 (sync and the relay) with LLD-05's
//   invite bundles. No relay exists yet, so both report "unavailable".
// - WorkItemSections and SummarySource: LLD-08 (templates and current-state
//   summaries). Until templates exist, work items have no requirement
//   sections, and there are no summaries to flag as stale.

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

/** A work item's template sections, such as its requirements. LLD-08 replaces the stub. */
export type WorkItemSections = {
  requirements(workItem: { id: string; title: string; goal: string | null }): string[];
};

/** The stub: no template, so no requirement lines beyond the goal the screen already shows. */
export const noSections: WorkItemSections = { requirements: () => [] };

/** Current-state summaries whose facts were superseded. LLD-08 replaces the stub. */
export type SummarySource = {
  stale(project: string): Promise<{ summary: string; reason: string }[]>;
};

/** The stub: no summaries exist before LLD-08. */
export const noSummaries: SummarySource = { stale: async () => [] };
