// Where the hosted Commons lives: the relay (LLD-04) and the website. Kept in
// its own module with no imports, so the worker's sync, the invite screen,
// and the site's Content Security Policy (vite.config.ts) read one value each.

/** The relay a new device syncs through, until the person picks another in Settings. */
export const DEFAULT_RELAY_URL = "wss://commons-relay.commons-memory.workers.dev";

/** The website invite links open, so a link made on any copy of the site works for everyone. */
export const DEFAULT_SITE_URL = "https://commons-memory.pages.dev";

/** What the person is told when the saved relay isn't one this build's policy allows. */
export const RELAY_BLOCKED_MESSAGE =
  "This browser's saved relay isn't allowed by this version of Commons. Choose a relay in Settings.";
