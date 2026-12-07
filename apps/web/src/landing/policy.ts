// The landing page's Content Security Policy (LLD-09). The page runs no
// worker, no WebAssembly, and no request to any other origin, so its policy
// is tighter than the app's: scripts, styles, fonts, and images from the site
// only, no workers, and frames only from the video's origin once there is one.
// vite.config.ts writes it into the page's meta tag and into `_headers`.

/** The origin the landing page may frame: the video's, or none. Refuses a URL that isn't https. */
export function videoOrigin(url: string | null): string | null {
  if (url === null) {
    return null;
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error("The video's embed URL must use https.");
  }
  return parsed.origin;
}

/** The landing page's policy, for the video at `url` (or none). */
export function landingPolicy(url: string | null): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'none'",
    `frame-src ${videoOrigin(url) ?? "'none'"}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}
