// The landing page's settings (LLD-09): where the app lives, the video, and
// the links. The video is a file on this site, so the landing page's
// Content Security Policy needs no other origin for it.

import { APP_PATH } from "../shared/routes";

/** The app's folder without its trailing slash, which the host redirects to APP_PATH. */
export const APP_FOLDER = APP_PATH.slice(0, -1);

/** The landing page's display headline (owner decision, Dec 10 2026: context integrity, not memory). */
export const HEADLINE = "Context your agents can trust.";

/** The line under the headline. The meta description is HEADLINE, then PITCH. */
export const PITCH = "Your agents remember. Commons checks it's still true.";

/** The product image under the hero: the sample's why chain, from `npm run hero-image`. */
export const HERO_IMAGE = "/why-chain.png";

/** The product image's size in CSS pixels: the clip e2e/hero-image.spec.ts takes, and the img's size. */
export const HERO_IMAGE_SIZE = { width: 640, height: 880 } as const;

/** The product image's pixel density: the file is HERO_IMAGE_SIZE times this. */
export const HERO_IMAGE_SCALE = 2;

/**
 * The presentation video, served from this site like the rest of the page,
 * so a judge can watch it with no login and no other site. The captions are
 * burned into the picture; the track is there for screen readers and search,
 * off by default so it does not cover them. Built by `video/` (docs/guide.md).
 */
export const VIDEO = {
  src: "/media/commons-demo.mp4",
  poster: "/media/commons-demo-poster.jpg",
  captions: "/media/commons-demo.vtt",
  title: "Commons in two minutes",
  length: "1:59",
} as const;

/** The source code. */
export const REPO_URL = "https://github.com/XuechunHHH/commons";

/** The README, as GitHub shows it on the repo's page. */
export const README_URL = `${REPO_URL}#readme`;
