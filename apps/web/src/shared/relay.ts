// The hosted relay (LLD-04). Kept in its own module with no imports, so the
// worker's sync and the site's Content Security Policy (vite.config.ts) both
// read this one value.

/** The relay a new device syncs through, until the person picks another in Settings. */
export const DEFAULT_RELAY_URL = "wss://commons-relay.commons-memory.workers.dev";
