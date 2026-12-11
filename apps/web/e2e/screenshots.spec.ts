// Screenshots of every screen at desktop and phone widths, for the owner's
// design review. Runs only with SCREENSHOTS=1 and writes apps/web/screenshots/.
// The invite and join screens come from sync.spec.ts, which reaches them for real.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { JUDGING_DAY, open, openCard, openFlagged, SAMPLE } from "./support";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");

const WIDTHS = [
  { name: "desktop", width: 1280, height: 860, scale: 1 },
  { name: "phone", width: 390, height: 844, scale: 2 },
] as const;

type Shot = { name: string; hash: string; prepare?: (page: Page) => Promise<void> };

const SHOTS: Shot[] = [
  { name: "home", hash: "#/" },
  { name: "licenses", hash: "/licenses/index.html" },
  {
    name: "brief",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Why did we switch to Stripe invoices?" }).click();
      await expect(page.getByRole("list", { name: "Decision chain" })).toBeVisible();
    },
  },
  {
    name: "to-check",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await expect(page.getByRole("region", { name: "To check: 1" })).toBeVisible();
    },
  },
  { name: "flagged", hash: `#/p/${SAMPLE}`, prepare: openFlagged },
  {
    name: "flagged-decide",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await openFlagged(page);
      await page.getByRole("button", { name: "Make a new decision" }).click();
    },
  },
  {
    name: "flagged-holds",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await openFlagged(page);
      await page.getByRole("button", { name: "Still holds" }).click();
    },
  },
  {
    name: "to-check-clean",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await openFlagged(page);
      await page.getByRole("button", { name: "Make a new decision" }).click();
      await page
        .getByLabel("Decision", { exact: true })
        .fill("Use Stripe invoices with the VAT number");
      await page.getByLabel("Reason").fill("Finance now needs the VAT number on each PDF.");
      await page.getByRole("button", { name: "Record decision" }).click();
      await expect(page.getByText(/decisions hold\. Checked just now\./)).toBeVisible();
    },
  },
  { name: "work", hash: `#/p/${SAMPLE}/work` },
  { name: "board", hash: `#/p/${SAMPLE}/board` },
  {
    name: "item",
    hash: `#/p/${SAMPLE}/board`,
    prepare: async (page) => {
      await openCard(page, "Finance needs a PDF attached to each invoice", "Done");
    },
  },
  { name: "milestones", hash: `#/p/${SAMPLE}/milestones` },
  { name: "updates", hash: `#/p/${SAMPLE}/updates` },
  { name: "decisions", hash: `#/p/${SAMPLE}/decisions` },
  {
    name: "decision",
    hash: `#/p/${SAMPLE}/decisions`,
    prepare: async (page) => {
      await page
        .getByRole("link", { name: "Use Stripe invoices, not our own PDFs" })
        .first()
        .click();
      await expect(page.getByRole("heading", { name: "Replaces" })).toBeVisible();
    },
  },
  {
    name: "time",
    hash: `#/p/${SAMPLE}/time`,
    prepare: async (page) => {
      await page.getByLabel("Show the project at").fill(String(Date.UTC(2026, 11, 8, 23) - 1));
      await page.getByLabel("Compare with another hour").check();
      await expect(page.getByRole("list", { name: "Differences" })).toBeVisible();
    },
  },
  { name: "agent-start", hash: `#/p/${SAMPLE}/agent` },
  {
    name: "agent",
    hash: `#/p/${SAMPLE}/agent`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Play a recorded example" }).click();
      await page.getByRole("button", { name: "Allow once" }).click();
      await expect(page.getByText(/Share them with the project/)).toBeVisible();
      await page.getByText("Thinking", { exact: true }).click();
    },
  },
  { name: "settings", hash: `#/p/${SAMPLE}/settings` },
  {
    name: "new-project",
    hash: "#/",
    prepare: async (page) => {
      await page.getByRole("button", { name: "New project" }).first().click();
      await expect(page.getByRole("dialog")).toBeVisible();
    },
  },
];

test.skip(process.env.SCREENSHOTS !== "1", "set SCREENSHOTS=1 to write the screenshots");

for (const size of WIDTHS) {
  for (const shot of SHOTS) {
    test(`${shot.name} at ${size.name} width`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        deviceScaleFactor: size.scale,
      });
      const page = await context.newPage();
      // Only the clock is fixed: timers still run, so the agent example plays.
      await page.clock.setFixedTime(JUDGING_DAY);
      if (shot.hash.startsWith("/")) {
        await page.goto(shot.hash);
        await expect(page.locator("h1")).toBeVisible();
      } else {
        await open(page, shot.hash);
      }
      await shot.prepare?.(page);
      await page.waitForTimeout(400);
      await page.screenshot({
        path: join(OUT, `${shot.name}-${size.name}.png`),
        fullPage: shot.name !== "new-project" && shot.name !== "item",
        animations: "disabled",
      });
      await context.close();
    });
  }
}
