// Screenshots of every screen at desktop and phone widths, for the owner's
// design review. Runs only with SCREENSHOTS=1 and writes apps/web/screenshots/.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "screenshots");

const WIDTHS = [
  { name: "desktop", width: 1280, height: 860, scale: 1 },
  { name: "phone", width: 390, height: 844, scale: 2 },
] as const;

type Shot = { name: string; hash: string; prepare?: (page: Page) => Promise<void> };

const SHOTS: Shot[] = [
  { name: "home", hash: "#/" },
  {
    name: "brief",
    hash: `#/p/${SAMPLE}`,
    prepare: async (page) => {
      await page.getByRole("button", { name: "Why did we switch to Stripe invoices?" }).click();
      await expect(page.getByRole("list", { name: "Decision chain" })).toBeVisible();
    },
  },
  { name: "work", hash: `#/p/${SAMPLE}/work` },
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
      await page.getByLabel("Show the project at").fill(String(Date.UTC(2026, 11, 3, 23) - 1));
      await page.getByLabel("Compare with another hour").check();
      await expect(page.getByRole("list", { name: "Differences" })).toBeVisible();
    },
  },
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
  { name: "join", hash: "#join=example.not-a-secret" },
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
      if (shot.hash.startsWith("#join")) {
        await page.goto(`/${shot.hash}`);
        await expect(page.getByText("Joining isn't available")).toBeVisible();
      } else {
        await open(page, shot.hash);
      }
      await shot.prepare?.(page);
      await page.waitForTimeout(400);
      await page.screenshot({
        path: join(OUT, `${shot.name}-${size.name}.png`),
        fullPage: shot.name !== "new-project",
        animations: "disabled",
      });
      await context.close();
    });
  }
}
