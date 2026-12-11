// The limits on one import from a source (LLD-10), so a project stays within
// Relate's limit of about 100k events (HLD section 9). An import that would
// pass one stops, and says which and how many items it kept.

/** The most items one import writes. */
export const MAX_IMPORT_ITEMS = 2_000;

/** The most API requests one import makes. */
export const MAX_IMPORT_REQUESTS = 20_000;

/** An import stops once the project holds this many events. */
export const MAX_PROJECT_EVENTS_FOR_IMPORT = 80_000;

/** The most docs one import reads: a GitHub repo's (README, `docs/`, ADRs), or a local folder's markdown files. */
export const MAX_IMPORT_DOCS = 200;

/** The largest doc one GitHub or folder import reads, in bytes. */
export const MAX_IMPORT_DOC_BYTES = 256 * 1024;

/** Which budget an import has reached. */
export type ImportBudget = "items" | "requests" | "projectEvents";

/** What an import has used so far. */
export type ImportUsage = { items: number; requests: number; projectEvents: number };

/**
 * The first budget `usage` has reached, or null while the import may go on.
 * A connector checks it before each request and each write.
 */
export function reachedBudget(usage: ImportUsage): ImportBudget | null {
  if (usage.items >= MAX_IMPORT_ITEMS) {
    return "items";
  }
  if (usage.requests >= MAX_IMPORT_REQUESTS) {
    return "requests";
  }
  if (usage.projectEvents >= MAX_PROJECT_EVENTS_FOR_IMPORT) {
    return "projectEvents";
  }
  return null;
}

/** Fresh usage, for requests outside an import, such as an update's send (LLD-12). */
export function freshUsage(): ImportUsage {
  return { items: 0, requests: 0, projectEvents: 0 };
}
