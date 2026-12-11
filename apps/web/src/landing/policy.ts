// The landing page's Content Security Policy (LLD-09). The page runs no
// worker, no WebAssembly, and no request to any other origin, so its policy
// is tighter than the app's: scripts, styles, fonts, images, and the video
// from the site only, no workers, and no frames.
// vite.config.ts writes it into the page's meta tag and into `_headers`.

/** The landing page's policy. */
export function landingPolicy(): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "media-src 'self'",
    "connect-src 'self'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}
