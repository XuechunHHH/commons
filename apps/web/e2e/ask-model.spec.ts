// L3: "ask the project" with the real embedding model, in Chromium against
// the production build and the production headers (the preview server sends
// the same headers as `_headers`). On the hosted site the 23 MB model took
// 109 s to download, and Ask waited for it, so the answer never showed.
// These tests hold the model's response to recreate that download, and need
// the model on the site: run `npm run assets -w apps/web` first.

import { expect, type Page, type Route, test } from "@playwright/test";
import { MODEL_BASE, MODEL_FILES } from "../src/worker/embedder";
import { HAS_MODEL, open, SAMPLE } from "./support";

/** The longest an exact-match answer may take, from the click on Ask. */
const EXACT_ANSWER_MS = 10_000;

/** The worker waits this long for the model (SEMANTIC_WAIT_MS), plus the time the answer takes. */
const SEMANTIC_LIMIT_MS = 30_000;

const QUESTION = "Why did we switch to Stripe invoices?";

/** Holds the model's response until `release` is called, as a slow network does. */
async function holdModel(page: Page): Promise<{ release: () => void }> {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${MODEL_BASE}${MODEL_FILES.model}`, async (route: Route) => {
    await released;
    await route.continue().catch(() => {});
  });
  return { release };
}

async function askAndTime(page: Page): Promise<number> {
  await page.getByRole("textbox", { name: "Ask the project" }).fill(QUESTION);
  const start = Date.now();
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const chain = page.getByRole("list", { name: "Decision chain" });
  await expect(
    chain.getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }),
  ).toBeVisible({ timeout: EXACT_ANSWER_MS });
  await expect(
    chain.getByRole("link", { name: "Email invoices as HTML, with no PDF" }),
  ).toBeVisible({ timeout: EXACT_ANSWER_MS });
  const elapsed = Date.now() - start;
  expect(elapsed).toBeLessThan(EXACT_ANSWER_MS);
  return elapsed;
}

test.beforeEach(() => {
  expect(HAS_MODEL, "These tests need the real model: run `npm run assets -w apps/web`.").toBe(
    true,
  );
});

test("answers why at once while the model downloads, then keeps it with a note after the time limit", async ({
  page,
}) => {
  const model = await holdModel(page);
  await open(page, `#/p/${SAMPLE}`);
  const elapsed = await askAndTime(page);
  test.info().annotations.push({ type: "exact answer", description: `${elapsed} ms` });
  await expect(page.getByText("Exact match. Semantic search is loading.")).toBeVisible();
  // The model never arrives in time: the exact answer stays, with a short note.
  await expect(page.getByText(/Semantic search took too long to load/)).toBeVisible({
    timeout: SEMANTIC_LIMIT_MS,
  });
  await expect(
    page
      .getByRole("list", { name: "Decision chain" })
      .getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }),
  ).toBeVisible();
  model.release();
});

test("answers why at once, then by meaning once the real model has loaded", async ({ page }) => {
  const model = await holdModel(page);
  await open(page, `#/p/${SAMPLE}`);
  const elapsed = await askAndTime(page);
  test.info().annotations.push({ type: "exact answer", description: `${elapsed} ms` });
  await expect(page.getByText("Exact match. Semantic search is loading.")).toBeVisible();
  // The download finishes: onnxruntime-web loads its WebAssembly under the
  // worker's policy, and the answer is replaced by the one found by meaning.
  model.release();
  await expect(page.getByText(/Found by meaning with an embedding model/)).toBeVisible({
    timeout: SEMANTIC_LIMIT_MS,
  });
  await expect(
    page
      .getByRole("list", { name: "Decision chain" })
      .getByRole("link", { name: "Use Stripe invoices, not our own PDFs" }),
  ).toBeVisible();
  await expect(page.getByText("Exact match. Semantic search is loading.")).toHaveCount(0);
});
