// Interfaces for parts of Commons that other LLDs build, each with the one
// local implementation this build has. Every stub says plainly that the
// feature is not available: none of them pretends to work. Sync and invites
// were stubs here until LLD-04; they live in worker/sync/ now.
//
// - SummarySource: LLD-08's stale current-state summaries. Core builds a
//   summary and checks it against the project, but staleness needs a summary
//   saved earlier, and nothing in the browser saves one yet.

/** Current-state summaries whose facts were superseded. A saved-summary store replaces the stub. */
export type SummarySource = {
  stale(project: string): Promise<{ summary: string; reason: string }[]>;
};

/** The stub: no saved summaries, so none is stale. */
export const noSummaries: SummarySource = { stale: async () => [] };
