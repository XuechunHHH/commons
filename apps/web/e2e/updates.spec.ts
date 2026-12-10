// L3: proposed updates (LLD-12) in Chromium against the production build.
// The sample shows its two proposals in the Updates tab, with the count on
// the tab. Approving the GitHub one in a browser without a write token
// shows "Needs a write token", and nothing reaches GitHub.

import { expect, test } from "@playwright/test";
import { open, SAMPLE } from "./support";

test("the sample shows 2 proposals, and approving one without a token needs a write token", async ({
  page,
}) => {
  const github: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).hostname.endsWith("github.com")) {
      github.push(request.url());
    }
  });
  await open(page, `#/p/${SAMPLE}/updates`);
  await expect(page.getByRole("link", { name: /^Updates/ })).toHaveAccessibleName(
    "Updates 2 open proposals",
  );
  const open2 = page.getByRole("list", { name: "Open proposals" });
  await expect(open2.getByRole("article")).toHaveCount(2);
  const issue = page.getByRole("article", { name: /Alert when a webhook event fails 6 times/ });
  await expect(issue.getByText("State: open → closed")).toBeVisible();
  const row = page.getByRole("article", { name: /Tell finance about Stripe invoice PDFs/ });
  await expect(row.getByText("Status: In progress → Done")).toBeVisible();

  await issue.getByRole("button", { name: "Approve" }).click();
  await expect(issue.getByText("Needs a write token.")).toBeVisible();
  await expect(issue.getByRole("button", { name: "Send" })).toHaveCount(0);
  // Approved is still open, so the count stays.
  await expect(page.getByRole("link", { name: /^Updates/ })).toHaveAccessibleName(
    "Updates 2 open proposals",
  );
  expect(github).toEqual([]);
});

test("the board marks a card an open proposal targets", async ({ page }) => {
  await open(page, `#/p/${SAMPLE}/board`);
  await expect(page.getByText("Update proposed").first()).toBeVisible();
});
