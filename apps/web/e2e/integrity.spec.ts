// L3: context integrity (LLD-14) in Chromium against the production build.
// The sample's Stripe decision rests on GitHub #9, which changed after it,
// so the Brief shows one decision to check. "Make a new decision" replaces
// it, and the card goes back to its clean line.

import { expect, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

test('the sample shows "To check: 1", and Make a new decision clears it', async ({ page }) => {
  await open(page, `#/p/${SAMPLE}`);
  const card = page.getByRole("region", { name: "To check: 1" });
  await expect(card).toBeVisible();
  await expect(card.getByText("Changed", { exact: true })).toBeVisible();
  await card.getByRole("link", { name: /Use Stripe invoices, not our own PDFs/ }).click();

  await expect(
    page.getByRole("heading", { name: "Use Stripe invoices, not our own PDFs", level: 2 }),
  ).toBeVisible();
  const chain = page.getByRole("list", { name: "Why chain" });
  await expect(chain.getByText("Changed", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "What the decision used" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "The source now" })).toBeVisible();

  await page.getByRole("button", { name: "Make a new decision" }).click();
  await expect(page.getByLabel("Replaces")).toHaveValue(/^[0-9a-f]{64}$/);
  await page
    .getByLabel("Decision", { exact: true })
    .fill("Use Stripe invoices with the VAT number");
  await page.getByLabel("Reason").fill("Finance now needs the VAT number on each PDF.");
  await page.getByRole("button", { name: "Record decision" }).click();

  await expect(page.getByText(/^All \d+ decisions hold\. Checked just now\.$/)).toBeVisible();
  await expect(page.getByRole("region", { name: /^To check: / })).toHaveCount(0);
});

test("Still holds asks for a reason, and the row leaves To check", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}`);
  await page
    .getByRole("region", { name: "To check: 1" })
    .getByRole("link", { name: /Use Stripe invoices, not our own PDFs/ })
    .click();
  await page.getByRole("button", { name: "Still holds" }).click();
  await page.getByLabel("Why it still holds").fill("Stripe's PDF already shows the VAT number.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/^All \d+ decisions hold\. Checked just now\.$/)).toBeVisible();
});
