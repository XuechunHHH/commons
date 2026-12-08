// The live view's wire constants (LLD-03), shared by the daemon that serves
// it and the web app that pairs with it, so both read one value each.

/** The only address the live view binds. */
export const LIVE_HOST = "127.0.0.1";

/** How long a new connection has to authenticate, in ms. */
export const LIVE_AUTH_TIMEOUT_MS = 5_000;

/** Wrong pairing codes allowed before pairing pauses. */
export const MAX_PAIRING_ATTEMPTS = 5;

/** The pairing code's characters: no 0, O, 1, I, or L, so a code read off a terminal is typed correctly. */
export const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** How many characters a pairing code has. */
export const PAIRING_LENGTH = 8;

/** WebSocket close codes the live view uses. */
export const LIVE_CLOSE_CODES = { unauthorized: 4401, badMessage: 4400, tooMany: 4429 } as const;
