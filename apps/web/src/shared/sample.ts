// The sample project's id, shared by the worker, the screens, the landing
// page, and the tests. Its events come from `data/sample-events.json`.

/** The sample project's id, as in `data/sample-events.json`. */
export const SAMPLE_ID = "sample-billing-rewrite";

/**
 * The edition of the sample's story. Bump it whenever the story in
 * `data/sample-events.json` changes, so a browser that holds an older
 * sample replaces it with the new one on its next start. Edition 2 is the
 * four-day story of Dec 7 to Dec 10, 2026. Edition 3 adds finance's Dec 10
 * edit of GitHub issue #9, the change `check` shows for the Stripe
 * decision (LLD-14).
 */
export const SAMPLE_EDITION = 3;
