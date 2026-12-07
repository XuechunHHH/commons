// L3: the landing page (LLD-09 section 3) in Chromium against the production
// build. It loads with no errors, shows the pitch and the video slot, "Try
// Commons" opens the sample project, old app addresses go on to /app/, and
// axe finds no serious or critical violation at desktop or phone width.
// With SCREENSHOTS=1 it writes landing-desktop.png and landing-phone.png.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { APP_PATH, LICENSES_URL, REPO_URL, TRY_URL, VIDEO_EMBED_URL } from "../src/landing/config";
import { SAMPLE } from "./support";

const PITCH =
  "Open a URL, and your agents and your teammates' agents share one memory, live, even offline, with no account and no server reading your data.";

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
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(PITCH);
  return { problems, response };
}

test("the landing page loads with no errors, and shows the pitch, the video slot, and the links", async ({
  page,
}) => {
  const { problems, response } = await openLanding(page);
  await page.waitForLoadState("networkidle");
  expect(problems).toEqual([]);
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("connect-src 'self';");
  expect(policy).toContain(VIDEO_EMBED_URL === null ? "frame-src 'none'" : "frame-src https://");
  expect(page.workers()).toHaveLength(0);
  const video = page.getByRole("region", { name: "Commons in two minutes" });
  if (VIDEO_EMBED_URL === null) {
    await expect(video.getByText("The two-minute film is on its way.")).toBeVisible();
  } else {
    await expect(video.locator("iframe")).toHaveAttribute("src", VIDEO_EMBED_URL);
  }
  await expect(page.getByRole("link", { name: "Source on GitHub" })).toHaveAttribute(
    "href",
    REPO_URL,
  );
  await expect(page.getByRole("link", { name: "Third-party licenses" })).toHaveAttribute(
    "href",
    LICENSES_URL,
  );
  const judges = page.getByRole("region", { name: "For judges" });
  await expect(judges.getByRole("listitem")).toHaveCount(5);
  const licenses = await page.request.get(LICENSES_URL);
  expect(licenses.status()).toBe(200);
});

test("Try Commons opens the sample project", async ({ page }) => {
  await openLanding(page);
  await page.getByRole("main").getByRole("link", { name: "Try Commons" }).click();
  await expect(page).toHaveURL(new RegExp(`${APP_PATH}#/p/${SAMPLE}$`));
  await expect(page.getByRole("heading", { name: "Billing rewrite", level: 1 })).toBeVisible();
  expect(TRY_URL).toBe(`${APP_PATH}#/p/${SAMPLE}`);
});

test("each 'for judges' link opens its screen", async ({ page }) => {
  await openLanding(page);
  const links = page.getByRole("region", { name: "For judges" }).getByRole("link");
  const hrefs = await links.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("href") ?? ""),
  );
  for (const href of hrefs.filter((value) => value.startsWith(APP_PATH))) {
    await page.goto(href);
    await expect(page.getByRole("link", { name: "Commons" })).toBeVisible();
    await expect(page.locator("[data-loading]")).toHaveCount(0);
    await expect(page.getByText("That link doesn't match a screen.")).toHaveCount(0);
  }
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
  // The preview server sends what the rules say.
  const landing = await page.request.get("/");
  expect(landing.headers()["content-security-policy"]).toBe(
    block("/")[2]?.replace("Content-Security-Policy: ", ""),
  );
});
