// Before LLD-09 the app lived at `/`, so links to its screens look like
// `/#/p/<project>` and invite links like `/#join=<project>.<secret>`. The
// landing page now has `/`: any address with an app route in its fragment
// goes to the same route under /app/. `location.replace` adds no history
// entry, so an invite secret is only in the new address, and the app then
// takes it out of the address bar first thing (app/joinLink.ts).

import { APP_PATH } from "./config";

/** Whether a fragment names an app route: a screen, or an invite link. */
export function isAppRoute(hash: string): boolean {
  return hash.startsWith("#/") || hash === "#join" || hash.startsWith("#join=");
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
