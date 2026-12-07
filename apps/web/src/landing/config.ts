// The landing page's settings (LLD-09): where the app lives, the video, and
// the links. The build reads VIDEO_EMBED_URL too, through policy.ts, to allow
// exactly that video's origin in the landing page's Content Security Policy.

import { APP_PATH } from "../shared/routes";

/** The app's folder without its trailing slash, which the host redirects to APP_PATH. */
export const APP_FOLDER = APP_PATH.slice(0, -1);

/** The landing page's display headline (owner decision, #39). */
export const HEADLINE = "One memory for every agent on your team.";

/** The one-line pitch, as the README and Devpost say it: the lede under the headline, and the meta description. */
export const PITCH =
  "Open a URL, and your agents and your teammates' agents share one memory, live, even offline, with no account and no server reading your data.";

/**
 * The 1 to 2 minute video, as an embed URL a judge can watch without a
 * login, such as `https://www.youtube-nocookie.com/embed/<id>`. Null until
 * the owner records it: the page shows a placeholder instead.
 */
export const VIDEO_EMBED_URL: string | null = null;

/** The source code. */
export const REPO_URL = "https://github.com/XuechunHHH/commons";

/** The README, as GitHub shows it on the repo's page. */
export const README_URL = `${REPO_URL}#readme`;
