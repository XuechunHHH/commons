// Before LLD-09 the app lived at `/`, so saved links to its screens look like
// `/#/p/<project>`, and invite links made before core's INVITE_PATH look like
// `/#join=<project>.<secret>`. Any address at `/` whose fragment names an app
// route goes to the same route under /app/. `location.replace` adds no
// history entry, and the app then takes an invite's secret out of the
// address bar first thing (app/joinLink.ts). This module imports only
// shared/routes.ts, which imports nothing, so it can run first
// (redirectFirst.ts).

import { APP_PATH, isJoinHash } from "../shared/routes";

/** Whether a fragment names an app route: a screen (`#/…`, `#p/…`), or an invite link. */
export function isAppRoute(hash: string): boolean {
  return hash.startsWith("#/") || hash.startsWith("#p/") || isJoinHash(hash);
}

/** The app address for an old one, or null when the address is the landing page's own. */
export function appAddress(location: { search: string; hash: string }): string | null {
  return isAppRoute(location.hash) ? `${APP_PATH}${location.search}${location.hash}` : null;
}

/** Sends an old app address on to /app/. Returns true when it did. */
export function redirectOldRoute(location: Location): boolean {
  const target = appAddress(location);
  if (target === null) {
    return false;
  }
  location.replace(target);
  return true;
}

let leaving = false;

/** Whether this page has started leaving for /app/, so main.tsx renders nothing. */
export function isLeaving(): boolean {
  return leaving;
}

/**
 * Sends this page on to /app/ if its address names an app route, now and on
 * any later fragment change. Called once, by redirectFirst.ts.
 */
export function startRedirects(window: Window): void {
  leaving = redirectOldRoute(window.location);
  window.addEventListener("hashchange", () => {
    leaving = redirectOldRoute(window.location) || leaving;
  });
}
