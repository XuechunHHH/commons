// L3: "Copy into a real project" on the sample. The copy opens with its
// note and "To check: 1", syncs through apps/relay on 127.0.0.1, and its
// invite link lets a teammate in from a second browser context, who sees
// the same story and the same flag.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

const SHOTS = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");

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
}

function tab(page: Page, name: string) {
  return page.getByRole("navigation", { name: "Project" }).getByRole("link", { name });
}

test("copy the sample, open the copy with To check 1, and invite a teammate into it", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ana = await (await browser.newContext()).newPage();
  await open(ana, `#/p/${SAMPLE}`);
  await ana.getByRole("button", { name: "Copy into a real project" }).click();
  const dialog = ana.getByRole("dialog", { name: "Copy into a real project" });
  await expect(
    dialog.getByText("Makes a project you own, with this story. You can invite teammates."),
  ).toBeVisible();
  await scan(ana);
  await shoot(ana, "sample-copy-confirm");
  await dialog.getByRole("button", { name: "Make my copy" }).click();

  await expect(ana.getByRole("heading", { name: "Billing rewrite copy", level: 1 })).toBeVisible();
  await expect(ana.getByText("This is your copy")).toBeVisible();
  await expect(ana.getByRole("region", { name: "To check: 1" })).toBeVisible();
  await expect(ana.getByTestId("sync-status")).toHaveText(/Synced/, { timeout: 30_000 });
  await scan(ana);
  await shoot(ana, "sample-copy-brief");

  await tab(ana, "Settings").click();
  await ana.getByRole("button", { name: "Make an invite link" }).click();
  const link = await ana.getByLabel("Invite link").inputValue();
  expect(link).toMatch(/\/app\/#join=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  const bo = await (await browser.newContext()).newPage();
  await bo.goto(link);
  await expect(bo.getByRole("heading", { name: "You were invited to a project" })).toBeVisible();
  await bo.getByRole("button", { name: "Join the project" }).click();
  await expect(bo.getByRole("heading", { name: "Billing rewrite copy", level: 1 })).toBeVisible();
  await expect(bo.getByTestId("sync-status")).toHaveText(/Synced/, { timeout: 30_000 });
  await expect(bo.getByRole("region", { name: "To check: 1" })).toBeVisible({ timeout: 30_000 });
  await tab(bo, "Decisions").click();
  await expect(
    bo.getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }).first(),
  ).toBeVisible();
  await shoot(bo, "sample-copy-teammate");
});
