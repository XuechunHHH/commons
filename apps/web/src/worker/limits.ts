// The worker's own limits. Limits that events have come from core
// (MAX_TEXT_LENGTH, MAX_NAME_LENGTH); the page gets all of them in Hello.

/**
 * The most events this browser keeps for one project: the window LLD-07
 * section 5 sets, because Relate's browser build uses about 2.5 GB at
 * 100,000 events and wasm32 stops at 4 GB.
 */
export const EVENT_WINDOW = 100_000;

/** The longest question the ask box takes. */
export const MAX_QUESTION_LENGTH = 1_000;

/** The largest project file import reads: 64 MB. */
export const MAX_PROJECT_FILE_BYTES = 64 * 1024 * 1024;

/**
 * How many project stores stay open at once. Each open store holds its graph
 * in WebAssembly memory, so the least recently used one closes when a request
 * would leave more open.
 */
export const MAX_OPEN_STORES = 4;

/** How many past hours the time slider keeps built. */
export const AT_CACHE_SIZE = 12;
