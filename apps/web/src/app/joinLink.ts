// The invite link a page was opened with. Its fragment holds the invite's
// secret (`#join=<project>.<secret>`). `takeJoinLinkFromAddress` runs from
// scrubJoinLink.ts, main.tsx's first import, before any other module: it keeps the link in
// memory and replaces the address with plain `#join`, so the secret is in no
// later history entry, no screenshot of the address bar, and no error report.
// Browsers never send a fragment to a server, and this code never stores it.
// The browser's own history of visited pages may still list the first
// address until it is cleared, so an invite works once and expires.

/** The fragment an invite link's route has once its secret is taken out. */
export const JOIN_HASH = "#join";

/** Whether a fragment is an invite link's route, with or without its secret. */
export function isJoinHash(hash: string): boolean {
  return hash === JOIN_HASH || hash.startsWith(`${JOIN_HASH}=`);
}

let held: string | null = null;
const listeners = new Set<(link: string) => void>();

/** Moves an invite link's secret out of the address bar. Call once, before anything else. */
export function takeJoinLinkFromAddress(location: Location, history: History): void {
  if (location.hash.startsWith(`${JOIN_HASH}=`)) {
    held = location.href;
    history.replaceState(null, "", `${location.pathname}${location.search}${JOIN_HASH}`);
    for (const listener of listeners) {
      listener(held);
    }
  }
}

/** The invite link this page was opened with, if it hasn't been used. */
export function heldJoinLink(): string | null {
  return held;
}

/** Forgets the link, once it was used or the person went elsewhere. */
export function forgetJoinLink(): void {
  held = null;
}

/** Calls `listener` with each invite link taken from the address later. Returns an unsubscribe. */
export function onJoinLink(listener: (link: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
