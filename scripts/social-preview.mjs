// Renders assets/social-preview.png (1280x640), the image GitHub shows when the repo link is shared.
// Run from the repo root after npm ci: node scripts/social-preview.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { chromium } = require("playwright");
const font = readFileSync(
  new URL(
    "../node_modules/@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2",
    import.meta.url,
  ),
).toString("base64");
const logo = readFileSync(new URL("../assets/logo.svg", import.meta.url), "utf8");
const html = `<!doctype html><html><head><style>
@font-face { font-family: Newsreader; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 200 800; }
html, body { margin: 0; width: 1280px; height: 640px; background: #faf9f6; color: #1d1c1a; }
main { box-sizing: border-box; height: 100%; padding: 96px 112px; display: flex; flex-direction: column; justify-content: center; gap: 28px; font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; }
.brand { display: flex; align-items: center; gap: 18px; font-family: Newsreader, Georgia, serif; font-size: 44px; }
.brand svg { width: 84px; height: 56px; }
h1 { margin: 0; font-family: Newsreader, Georgia, serif; font-weight: 400; font-size: 76px; line-height: 1.08; letter-spacing: -0.01em; max-width: 980px; }
p { margin: 0; font-size: 28px; color: #5b5853; }
.accent { color: #a3482a; }
</style></head><body><main>
<div class="brand">${logo}<span>Commons</span></div>
<h1>The shared memory under every agent your team runs.</h1>
<p>Built from their work, GitHub, and Notion. On <span class="accent">Relate</span>, in your browser.</p>
</main></body></html>`;
const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1280, height: 640 },
  deviceScaleFactor: 1,
});
await page.setContent(html);
await page.evaluate("document.fonts.ready");
await page.screenshot({ path: new URL("../assets/social-preview.png", import.meta.url).pathname });
await browser.close();
console.log("wrote assets/social-preview.png");
