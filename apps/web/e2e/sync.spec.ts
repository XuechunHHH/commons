// L3: two people in two browser contexts, syncing through apps/relay on
// 127.0.0.1 (see playwright.config.ts): invite, join, live sync both ways,
// work while paused on one side, and a merge that flags the conflict made
// while apart. Never the hosted relay: the build's default relay is the local one.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { open, recordDecision } from "./support";

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");

/** The axe scan of a screen this flow reaches: no serious or critical issue (LLD-07 section 3). */
async function scan(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
    .analyze();
  const failing = result.violations.filter(
    (v) => v.impact === "serious" || v.impact === "critical",
  );
  expect(failing.map((v) => v.id)).toEqual([]);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.SCREENSHOTS !== "1") {
    return;
  }
  await page.screenshot({ path: join(SHOTS, `${name}-desktop.png`), fullPage: true });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, `${name}-phone.png`), fullPage: true });
  if (size !== null) {
    await page.setViewportSize(size);
  }
}

function tab(page: Page, name: string) {
  return page.getByRole("navigation", { name: "Project" }).getByRole("link", { name });
}

async function person(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  return context.newPage();
}

test("invite, join, sync both ways, keep working apart, and merge with the conflict flagged", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ana = await person(browser);
  await open(ana, "#/");
  await ana.getByRole("button", { name: "New project" }).first().click();
  await ana.getByRole("dialog").getByLabel("Name").fill("Team plan");
  await ana.getByRole("dialog").getByLabel("Goal").fill("Ship the beta together.");
  await ana.getByRole("dialog").getByRole("button", { name: "Create project" }).click();
  await expect(ana.getByRole("heading", { name: "Team plan", level: 1 })).toBeVisible();
  await expect(ana.getByTestId("sync-status")).toHaveText(/Synced/);

  await tab(ana, "Decisions").click();
  await recordDecision(ana, { choice: "Ship on Fridays", reason: "Reviews happen on Thursdays." });

  // Ana makes an invite link.
  await tab(ana, "Settings").click();
  await ana.getByRole("button", { name: "Make an invite link" }).click();
  const linkField = ana.getByLabel("Invite link");
  await expect(linkField).toBeVisible();
  const link = await linkField.inputValue();
  expect(link).toMatch(/\/app\/#join=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  await scan(ana);
  await shoot(ana, "invite");

  // Bo opens it in another browser. The secret leaves the address bar at once.
  const bo = await person(browser);
  await bo.goto(link);
  expect(new URL(bo.url()).hash).toBe("#join");
  await expect(bo.getByRole("heading", { name: "You were invited to a project" })).toBeVisible();
  await scan(bo);
  await shoot(bo, "join");
  await bo.getByRole("button", { name: "Join the project" }).click();
  await expect(bo.getByRole("heading", { name: "Team plan", level: 1 })).toBeVisible();

  // Ana's open tab lets Bo's device in; then Ana's history reaches Bo.
  await expect(bo.getByTestId("sync-status")).toHaveText(/Synced/, { timeout: 30_000 });
  await tab(bo, "Decisions").click();
  await expect(bo.getByRole("link", { name: "Ship on Fridays" }).first()).toBeVisible();

  // Bo writes, and it reaches Ana live.
  await recordDecision(bo, { choice: "Demo on Mondays", reason: "Customers can join then." });
  await tab(ana, "Decisions").click();
  await expect(ana.getByRole("link", { name: "Demo on Mondays" }).first()).toBeVisible();

  // Bo pauses sync and keeps working; Ana works too.
  await tab(bo, "Settings").click();
  await bo.getByLabel("Pause sync on this device").check();
  await expect(bo.getByTestId("sync-status")).toHaveText(/paused/);
  await tab(bo, "Decisions").click();
  await recordDecision(bo, {
    choice: "Ship on Tuesdays instead",
    reason: "Fridays leave no one to fix a bad release.",
    replaces: "Ship on Fridays",
  });
  await expect(bo.getByTestId("sync-status")).toHaveText(/1 change waiting/);
  await tab(ana, "Decisions").click();
  await recordDecision(ana, {
    choice: "Ship on Wednesdays instead",
    reason: "Midweek gives two days to watch it.",
    replaces: "Ship on Fridays",
  });

  // Bo resumes: both histories merge, and the two replacements are flagged.
  await tab(bo, "Settings").click();
  await bo.getByLabel("Pause sync on this device").uncheck();
  await expect(bo.getByTestId("sync-status")).toHaveText(/Synced/, { timeout: 30_000 });
  for (const page of [ana, bo]) {
    await tab(page, "Brief").click();
    await expect(page.getByText(/2 decisions replace/)).toBeVisible({ timeout: 30_000 });
  }
  await tab(bo, "Decisions").click();
  await expect(bo.getByRole("link", { name: "Ship on Wednesdays instead" }).first()).toBeVisible();
  await tab(ana, "Decisions").click();
  await expect(ana.getByRole("link", { name: "Ship on Tuesdays instead" }).first()).toBeVisible();
});
