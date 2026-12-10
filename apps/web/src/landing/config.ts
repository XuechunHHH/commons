// The landing page's settings (LLD-09): where the app lives, the video, and
// the links. The build reads VIDEO_EMBED_URL too, through policy.ts, to allow
// exactly that video's origin in the landing page's Content Security Policy.

import { APP_PATH } from "../shared/routes";

/** The app's folder without its trailing slash, which the host redirects to APP_PATH. */
export const APP_FOLDER = APP_PATH.slice(0, -1);

/** The landing page's display headline (owner decision, December 2026). */
export const HEADLINE = "The shared memory under every agent your team runs.";

/** The short lines under the headline. The meta description is HEADLINE, then PITCH. */
export const PITCH =
  "Claude Code, Codex, and Kiro each start from zero. Commons gives them one memory. It learns from their work, GitHub, and Notion. Ask why, and one graph query answers.";

/** The product image under the hero: the sample's why chain, from `npm run hero-image`. */
export const HERO_IMAGE = "/why-chain.png";

/** The product image's size in CSS pixels: the clip e2e/hero-image.spec.ts takes, and the img's size. */
export const HERO_IMAGE_SIZE = { width: 640, height: 880 } as const;

/** The product image's pixel density: the file is HERO_IMAGE_SIZE times this. */
export const HERO_IMAGE_SCALE = 2;

/**
 * The 1 to 2 minute video, as an embed URL a judge can watch without a
 * login, such as `https://www.youtube-nocookie.com/embed/<id>`. Null until
 * the owner records it: the page then shows no video section at all.
 */
export const VIDEO_EMBED_URL: string | null = null;

/** The source code. */
export const REPO_URL = "https://github.com/XuechunHHH/commons";

/** The README, as GitHub shows it on the repo's page. */
export const README_URL = `${REPO_URL}#readme`;
