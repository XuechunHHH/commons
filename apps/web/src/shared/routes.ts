// The app's place in the site and the fragments that name its routes. This
// module imports nothing, on purpose: the landing page's redirect
// (landing/redirectFirst.ts) runs before any other code, so it may depend
// only on modules like this one. Core's INVITE_PATH and JOIN_FRAGMENT_KEY
// name the same values for invite links; a unit test keeps them equal.

/** Where the app lives in the site. The landing page is `/`. */
export const APP_PATH = "/app/";

/** The fragment an invite link's route has once its secret is taken out. */
export const JOIN_HASH = "#join";

/** Whether a fragment is an invite link's route, with or without its secret. */
export function isJoinHash(hash: string): boolean {
  return hash === JOIN_HASH || hash.startsWith(`${JOIN_HASH}=`);
}

/** The path of the app's home screen with the new-project dialog open. */
export const NEW_PROJECT_PATH = "new";

/** The address of that screen: the landing page's "Start a project" link. */
export const NEW_PROJECT_HASH = `#/${NEW_PROJECT_PATH}`;
