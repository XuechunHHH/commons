// L3: the landing page (LLD-09 section 3) in Chromium against the production
// build. It loads with no errors, shows the pitch and its product image,
// shows a video only once there is one, keeps every sentence short, "Try
// the sample" opens the sample project, "Start a project" opens a new project,
// old app addresses go on to /app/, unknown paths get the 404 page, and axe
// finds no serious or critical violation at desktop or phone width.
// With SCREENSHOTS=1 it writes landing-desktop.png and landing-phone.png.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { HEADLINE, HERO_IMAGE, PITCH, REPO_URL, VIDEO } from "../src/landing/config";
import { isExternal } from "../src/landing/links";
import { MAX_SENTENCE_WORDS, splitSentences, words } from "../src/landing/sentences";
import { APP_PATH, NEW_PROJECT_HASH } from "../src/shared/routes";
import { LICENSES_PATH } from "../src/shared/site";
import { SAMPLE } from "./support";

const WIDTHS = [
  { name: "desktop", width: 1280, height: 860 },
  { name: "phone", width: 390, height: 844 },
] as const;

const SCREENSHOTS = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");

/** Opens the landing page and collects console errors and failed requests. */
async function openLanding(page: Page) {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      problems.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request: ${request.url()}`));
  const response = await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(HEADLINE);
  await expect(page.getByText(PITCH)).toBeVisible();
  return { problems, response };
}

test("the landing page loads with no errors, and shows the pitch, the product image, and the links", async ({
  page,
}) => {
  const { problems, response } = await openLanding(page);
  await page.waitForLoadState("networkidle");
  expect(problems).toEqual([]);
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("connect-src 'self';");
  expect(policy).toContain("script-src 'self';");
  expect(policy).toContain("worker-src 'none'");
  expect(policy).toContain("frame-src 'none';");
  expect(policy).toContain("media-src 'self';");
  expect(page.workers()).toHaveLength(0);
  // The meta description is the headline, then the pitch.
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    `${HEADLINE} ${PITCH}`,
  );
  // The product image loads from the site itself.
  const image = page.getByRole("main").getByRole("img");
  await expect(image).toHaveAttribute("src", HERO_IMAGE);
  expect(await image.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(
    0,
  );
  // The video plays from the site itself: its file, poster, and captions load.
  await expect(page.locator("iframe")).toHaveCount(0);
  const video = page.getByRole("region", { name: VIDEO.title }).locator("video");
  await expect(video).toHaveAttribute("poster", VIDEO.poster);
  for (const path of [VIDEO.src, VIDEO.poster, VIDEO.captions]) {
    const response = await page.request.get(path);
    expect(response.ok(), path).toBe(true);
  }
  expect(
    await video.evaluate((node) => (node as HTMLVideoElement).canPlayType("video/mp4")),
  ).not.toBe("");
  await expect(page.getByRole("link", { name: "Source on GitHub" })).toHaveAttribute(
    "href",
    REPO_URL,
  );
  await expect(page.getByRole("link", { name: "Third-party licenses" })).toHaveAttribute(
    "href",
    LICENSES_PATH,
  );
  const judges = page.getByRole("region", { name: "For judges" });
  await expect(judges.getByRole("rowheader")).toHaveCount(5);
  const licenses = await page.request.get(LICENSES_PATH);
  expect(licenses.status()).toBe(200);
});

test(`no sentence the page shows is over ${MAX_SENTENCE_WORDS} words`, async ({ page }) => {
  for (const size of WIDTHS) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await openLanding(page);
    // biome-ignore lint/performance/useDomNodeTextContent: the rendered text, with a line break between blocks, is what a reader sees.
    const text = await page.locator("body").innerText();
    const all = splitSentences(text);
    expect(all).toContain(HEADLINE);
    expect(all.filter((sentence) => words(sentence) > MAX_SENTENCE_WORDS)).toEqual([]);
  }
});

test("external links open in a new tab, and internal links stay in this tab", async ({ page }) => {
  await openLanding(page);
  const links = await page.locator("a[href]").evaluateAll((nodes) =>
    nodes.map((node) => ({
      href: node.getAttribute("href") ?? "",
      target: node.getAttribute("target"),
      rel: node.getAttribute("rel"),
    })),
  );
  const external = links.filter((link) => isExternal(link.href));
  const internal = links.filter((link) => !isExternal(link.href));
  // The source on GitHub and the README are external; the sample, Start, the app, and licenses are not.
  expect(external.map((link) => link.href)).toEqual(expect.arrayContaining([REPO_URL]));
  expect(internal.map((link) => link.href)).toEqual(
    expect.arrayContaining([LICENSES_PATH, APP_PATH, "/"]),
  );
  for (const link of external) {
    expect(link, link.href).toMatchObject({ target: "_blank", rel: "noopener noreferrer" });
  }
  for (const link of internal) {
    expect(link, link.href).toMatchObject({ target: null, rel: null });
  }
});

test("Try the sample opens the sample project", async ({ page }) => {
  await openLanding(page);
  await page.getByRole("main").getByRole("link", { name: "Try the sample" }).click();
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#/p/${SAMPLE}$`));
  await expect(page.getByRole("heading", { name: "Billing rewrite", level: 1 })).toBeVisible();
});

test("Start a project opens the app with a new project's dialog, closing it leaves the home screen, and #/new opens it again", async ({
  page,
}) => {
  await openLanding(page);
  await page
    .getByRole("region", { name: HEADLINE })
    .getByRole("link", { name: "Start a project" })
    .click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#/$`));
  // Later, in the same tab, #/new opens the dialog again without a reload.
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, NEW_PROJECT_HASH);
  await expect(dialog).toBeVisible();
});

test("each 'for judges' link opens its screen", async ({ page }) => {
  await openLanding(page);
  const links = page.getByRole("region", { name: "For judges" }).getByRole("link");
  const hrefs = await links.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("href") ?? ""),
  );
  const app = hrefs.filter((value) => value.startsWith(APP_PATH));
  expect(app).toHaveLength(4);
  for (const href of app) {
    // A fresh load each time, so the screen checked is this link's, not the last one's.
    await page.goto("about:blank");
    await page.goto(href);
    await expect(page.getByRole("link", { name: "Commons" })).toBeVisible();
    await expect(page.locator("[data-loading]")).toHaveCount(0);
    await expect(page.getByText("That link doesn't match a screen.")).toHaveCount(0);
    if (href.includes("#/p/")) {
      await expect(page.getByRole("heading", { name: "Billing rewrite", level: 1 })).toBeVisible();
    } else {
      await expect(page.getByRole("dialog", { name: "New project" })).toBeVisible();
    }
  }
});

test("an unknown path gets the 404 page, under the site-wide policy", async ({ page }) => {
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Nothing is at this address." })).toBeVisible();
  expect(response?.headers()["content-security-policy"]).toContain("connect-src 'self' ws://");
  await page.getByRole("link", { name: "Open the app" }).click();
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}$`));
});

test("old app addresses at / go on to the same screen under /app/", async ({ page }) => {
  await page.goto(`/#/p/${SAMPLE}/work`);
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#/p/${SAMPLE}/work$`));
  await expect(page.getByRole("heading", { name: "Billing rewrite", level: 1 })).toBeVisible();
  // An invite link keeps its secret only until the app takes it out of the address.
  await page.goto("/#join=not-a-project.not-a-secret");
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#join$`));
  expect(page.url()).not.toContain("not-a-secret");
  const app = await page.request.get("/app", { maxRedirects: 0 });
  expect(app.status()).toBe(308);
  expect(app.headers().location).toBe(APP_PATH);
});

test("an app address that arrives as a fragment change on the landing page goes on to /app/", async ({
  page,
}) => {
  await openLanding(page);
  // Same path, new fragment: the browser changes only the fragment, with no reload.
  await page.goto("/#join=not-a-project.not-a-secret");
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#join$`));
  expect(page.url()).not.toContain("not-a-secret");
  await openLanding(page);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/p/${SAMPLE}/work`);
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#/p/${SAMPLE}/work$`));
});

for (const size of WIDTHS) {
  test(`axe finds no serious or critical issue on the landing page (${size.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await openLanding(page);
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
      .analyze();
    const failing = results.violations
      .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
      .map(
        (violation) => `${violation.id}: ${violation.nodes.map((node) => node.target).join(", ")}`,
      );
    expect(failing).toEqual([]);
    if (process.env.SCREENSHOTS === "1") {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(SCREENSHOTS, `landing-${size.name}.png`),
        fullPage: true,
      });
    }
  });
}

test("the built _headers gives the landing page and the worker their own policies, for Cloudflare Pages", async ({
  page,
}) => {
  const rules = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../dist/_headers"),
    "utf8",
  );
  const blocks = rules
    .split(/\n(?=\/)/)
    .map((block) => block.split("\n").map((line) => line.trim()));
  const block = (path: string) => blocks.find((lines) => lines[0] === path) ?? [];
  for (const path of ["/", "/index.html", "/assets/worker-*"]) {
    const lines = block(path);
    expect(lines[1], path).toBe("! Content-Security-Policy");
    expect(
      lines.filter((line) => line.startsWith("Content-Security-Policy:")),
      path,
    ).toHaveLength(1);
  }
  expect(block("/")[2]).toContain("frame-src");
  expect(block("/*")[1]).toMatch(/^Content-Security-Policy: /);
  // Exactly one built file is the worker's script, the one the worker rule names.
  const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
  const workers = readdirSync(join(dist, "assets")).filter((name) =>
    /^worker-[\w-]+\.js$/.test(name),
  );
  expect(workers).toHaveLength(1);
  expect(readdirSync(join(dist, "assets")).some((name) => /^react-[\w-]+\.js$/.test(name))).toBe(
    true,
  );
  // The preview server sends what the rules say.
  const landing = await page.request.get("/");
  expect(landing.headers()["content-security-policy"]).toBe(
    block("/")[2]?.replace("Content-Security-Policy: ", ""),
  );
});

test("the landing page's first import is the redirect, which reads only a chunk that imports nothing", () => {
  const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
  const read = (path: string) => readFileSync(join(dist, path), "utf8");
  const imports = (code: string) =>
    [...code.matchAll(/import(?:[^"'`;]*?from)?\s*["'`](\.\/[^"'`]+)["'`]/g)].map(
      (match) => match[1] ?? "",
    );
  const entry = read("index.html").match(/<script type="module"[^>]*src="(\/assets\/[^"]+)"/)?.[1];
  expect(entry).toBeDefined();
  const first = imports(read(entry ?? ""))[0] ?? "";
  expect(first).toMatch(/^\.\/redirect-[\w-]+\.js$/);
  const redirect = read(`assets/${first.slice(2)}`);
  for (const dependency of imports(redirect)) {
    expect(dependency).toMatch(/^\.\/routes-[\w-]+\.js$/);
    expect(imports(read(`assets/${dependency.slice(2)}`))).toEqual([]);
  }
  // The app's page never loads the redirect, which would send /app/#/p/... to /app/ again.
  const app = read("app/index.html").match(
    /<script type="module"[^>]*src="(\/assets\/[^"]+)"/,
  )?.[1];
  expect(imports(read(app ?? "")).some((path) => path.startsWith("./redirect-"))).toBe(false);
});
