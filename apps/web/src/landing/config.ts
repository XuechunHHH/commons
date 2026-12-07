// The landing page's settings (LLD-09): where the app lives, the video, and
// the links. The build reads VIDEO_EMBED_URL too, to allow exactly that
// video's origin in the landing page's Content Security Policy.

/** Where the app lives in the site. The landing page is `/`. */
export const APP_PATH = "/app/";

/** The sample project's id, as `data/sample-events.json` names it. */
export const SAMPLE_PROJECT = "sample-billing-rewrite";

/** "Try Commons": the app, opened on the sample project. */
export const TRY_URL = `${APP_PATH}#/p/${SAMPLE_PROJECT}`;

/**
 * The 1 to 2 minute video, as an embed URL a judge can watch without a
 * login, such as `https://www.youtube-nocookie.com/embed/<id>`. Null until
 * the owner records it: the page shows a placeholder instead.
 */
export const VIDEO_EMBED_URL: string | null = null;

/** The origin the landing page may frame: the video's, or none. */
export function videoOrigin(url: string | null = VIDEO_EMBED_URL): string | null {
  if (url === null) {
    return null;
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error("The video's embed URL must use https.");
  }
  return parsed.origin;
}

/** The source code. */
export const REPO_URL = "https://github.com/XuechunHHH/commons";

/** The third-party licenses page the build writes (see vite-licenses.ts). */
export const LICENSES_URL = "/licenses/index.html";
