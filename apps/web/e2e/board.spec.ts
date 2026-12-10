// L3: the multi-source board (LLD-11) in Chromium against the production
// build. The sample's board shows Commons tasks, GitHub items, and Notion
// rows; a GitHub card's panel shows the decision based on it, and that
// decision's chain opens; a Commons task moves with the keyboard.

import { expect, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

test("the sample's board shows all three sources, and a GitHub card leads to its decision's chain", async ({
  page,
}) => {
  await open(page, `#/p/${SAMPLE}/board`);
  await expect(page.getByText("Commons task").first()).toBeVisible();
  await expect(page.getByText("Notion row").first()).toBeVisible();
  await expect(page.getByText(/^GitHub (issue|PR) #\d+$/).first()).toBeVisible();

  await page.getByRole("link", { name: "Finance needs a PDF attached to each invoice" }).click();
  await expect(page).toHaveURL(/board\?item=[0-9a-f]{64}$/);
  const panel = page.getByRole("dialog", { name: "Finance needs a PDF attached to each invoice" });
  await expect(panel.getByText("GitHub issue #9")).toBeVisible();
  const decisions = panel.getByRole("region", { name: "Decisions based on it" });
  await decisions.getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }).click();
  await expect(
    page.getByRole("heading", { name: "Use Stripe invoices, not our own PDFs", level: 2 }),
  ).toBeVisible();
  const history = page.getByRole("list", { name: "Decision history" });
  await expect(
    history.getByRole("link", { name: "Render invoice PDFs ourselves with headless Chromium" }),
  ).toBeVisible();
});

test("filters stay in the address, and a task moves with the keyboard", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}/board`);
  await page.getByLabel("Source").selectOption("commons");
  await expect(page).toHaveURL(/board\?source=commons$/);
  // An imported item leaves, and a task linked to one stays with both chips.
  await expect(page.getByText("GitHub issue #9")).toHaveCount(0);
  await expect(page.getByText("Notion row")).toHaveCount(1);
  await page.reload();
  await expect(page.getByLabel("Source")).toHaveValue("commons");

  const menu = page.getByRole("button", { name: "Actions for Handle failed payments" });
  await menu.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Move to Done" })).toBeFocused();
  await page.keyboard.press("Enter");
  const done = page.getByRole("region", { name: "Done" });
  await expect(done.getByRole("link", { name: "Handle failed payments" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Moved" })).toHaveText(
    "Moved Handle failed payments to Done.",
  );
});

test("the milestones show progress in words", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}/milestones`);
  const invoices = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Invoices v1" }),
  });
  await expect(invoices.getByText(/^\d+ of \d+ done, \d+%$/)).toBeVisible();
  await expect(invoices.getByText("Due Dec 18")).toBeVisible();
});
