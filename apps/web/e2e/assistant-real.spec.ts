// L3, opt-in: the built-in assistant (LLD-09) in a clean Chromium against a
// real provider. The other assistant specs use a fake provider, so only this
// one proves that a real key, a real model, and the site's security policy
// work together. It is skipped unless ASSISTANT_REAL_PROVIDER names a
// provider and ASSISTANT_REAL_KEY holds its key (Ollama takes none). Never
// set these in CI. `scripts/assistant-real.sh <provider>` reads the key from
// the macOS Keychain and runs this spec.
//
// It runs against the local production build with production headers, or
// against ASSISTANT_REAL_SITE, such as https://commons-memory.pages.dev.
// ASSISTANT_REAL_MODEL picks a model other than the provider's default.
//
// ASSISTANT_REAL_FAKE=1 runs the same steps against a fake Anthropic
// provider on 127.0.0.1, so the spec itself can be checked without a key.
//
// The key is typed into a password field, and this spec turns off traces,
// screenshots, and videos, which would record it. On failure it writes a
// JSON report of what the page showed and which requests failed, with the
// key masked.

import { writeFile } from "node:fs/promises";
import { expect, type Page, type Response, test } from "@playwright/test";
import {
  ASSISTANT_PROVIDERS,
  type AssistantProvider,
  PROVIDER_INFO,
} from "../src/shared/assistant";
import {
  anthropic,
  FAKE_KEY,
  type FakeProvider,
  startFakeProvider,
} from "../src/worker/assistant/test-support";
import { open, SAMPLE } from "./support";

/** The request the spec sends, as a person would type it. */
const PROMPT = "Why did we switch to Stripe invoices? Then run check.";

/** How long one real turn may take: a few model calls and tool runs. */
const TURN_TIMEOUT = 240_000;

const FAKE = process.env.ASSISTANT_REAL_FAKE === "1";
const named = process.env.ASSISTANT_REAL_PROVIDER ?? "";
const PROVIDER: AssistantProvider | null = FAKE
  ? "anthropic"
  : (ASSISTANT_PROVIDERS as readonly string[]).includes(named)
    ? (named as AssistantProvider)
    : null;
const KEY = FAKE ? FAKE_KEY : (process.env.ASSISTANT_REAL_KEY ?? "");
const MODEL = process.env.ASSISTANT_REAL_MODEL ?? "";
const SITE = process.env.ASSISTANT_REAL_SITE;
const ready = PROVIDER !== null && (KEY !== "" || !PROVIDER_INFO[PROVIDER].needsKey);

// Traces, screenshots, and videos would record the key as it is typed.
test.use({ trace: "off", screenshot: "off", video: "off" });
if (SITE !== undefined && SITE !== "") {
  test.use({ baseURL: SITE });
}

/** Replaces the key, and anything shaped like a provider key, in text bound for the report. */
function mask(text: string, key: string): string {
  const masked = key === "" ? text : text.split(key).join("[key masked]");
  return masked.replace(/\b(sk|key|gsk|xai)-[A-Za-z0-9_-]{8,}/g, "$1-[masked]");
}

/** One failed request, as the report shows it. */
type FailedRequest = { url: string; status: number | null; message: string };

/** The provider's error message from a failed response, or its first 300 characters. */
async function errorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const found =
      typeof body.error === "string"
        ? body.error
        : (body.error?.message ?? body.message ?? text.slice(0, 300));
    return String(found);
  } catch {
    // A missing file on the site answers with the app's HTML page, which says nothing useful.
    return text.trimStart().startsWith("<") ? "(an HTML page)" : text.slice(0, 300);
  }
}

/** Everything visible that reads as an error: alerts, field errors, and the turn's stop line. */
async function visibleErrors(page: Page): Promise<string[]> {
  if (page.isClosed()) {
    return [];
  }
  const alerts = await page.getByRole("alert").allInnerTexts();
  const digest = await page.locator("#digest-title").allInnerTexts();
  return [...alerts, ...digest.filter((line) => line.startsWith("It stopped"))]
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

let fake: FakeProvider | undefined;

/** The failed requests of the running test, for its report. */
let failed: FailedRequest[] = [];

test.afterEach(async ({ page }, testInfo) => {
  await fake?.close();
  fake = undefined;
  // After a failed assertion or a timeout, write what the page showed and what failed.
  if (PROVIDER !== null && testInfo.status !== testInfo.expectedStatus) {
    const report = {
      provider: PROVIDER,
      model: MODEL === "" ? PROVIDER_INFO[PROVIDER].defaultModel : MODEL,
      site: SITE ?? "local production build",
      fake: FAKE,
      status: testInfo.status,
      visibleErrors: await visibleErrors(page),
      failedRequests: failed,
    };
    const path = testInfo.outputPath("assistant-real-report.json");
    await writeFile(path, `${mask(JSON.stringify(report, null, 2), KEY)}\n`);
    console.log(`Wrote the failure report to ${path}`);
  }
  failed = [];
});

test.describe("the assistant against a real provider", () => {
  test.skip(
    !ready,
    "Set ASSISTANT_REAL_PROVIDER (anthropic, openai, deepseek, or ollama) and ASSISTANT_REAL_KEY.",
  );

  test("explains the Stripe decision with why, runs check, and names the changed GitHub item", async ({
    page,
    context,
  }) => {
    test.setTimeout(TURN_TIMEOUT + 120_000);
    const provider = PROVIDER as AssistantProvider;
    const info = PROVIDER_INFO[provider];

    const sentTo = new Set<string>();
    context.on("request", (request) => {
      if (KEY !== "" && JSON.stringify(request.headers()).includes(KEY)) {
        sentTo.add(new URL(request.url()).origin);
      }
    });
    context.on("response", async (response) => {
      if (response.status() >= 400) {
        failed.push({
          url: response.url(),
          status: response.status(),
          message: await errorMessage(response),
        });
      }
    });
    context.on("requestfailed", (request) => {
      failed.push({
        url: request.url(),
        status: null,
        message: request.failure()?.errorText ?? "",
      });
    });

    if (FAKE) {
      fake = await startFakeProvider([
        anthropic.reply({
          tools: [{ id: "toolu_1", name: "why", input: { decision: "Stripe invoices" } }],
        }),
        anthropic.reply({ tools: [{ id: "toolu_2", name: "check", input: {} }] }),
        anthropic.reply({
          text: "We switched to Stripe invoices because rendering our own PDFs would take about 4 more days. Check flags that decision: finance changed GitHub issue #9 after it was made.",
        }),
      ]);
      const target = fake.origin;
      await context.route(`${info.origin}/**`, async (route) => {
        const request = route.request();
        if (request.method() === "OPTIONS") {
          await route.fulfill({
            status: 204,
            headers: {
              "access-control-allow-origin": "*",
              "access-control-allow-headers": "*",
              "access-control-allow-methods": "POST",
            },
          });
          return;
        }
        const response = await route.fetch({ url: `${target}${new URL(request.url()).pathname}` });
        await route.fulfill({
          response,
          headers: { ...response.headers(), "access-control-allow-origin": "*" },
        });
      });
    }

    await test.step("set the provider and the key in Settings", async () => {
      await open(page, `#/p/${SAMPLE}/settings`);
      const form = page.getByRole("form", { name: "Assistant settings" });
      await form.getByLabel("Provider").selectOption({ label: info.label });
      if (MODEL !== "") {
        await form.getByLabel("Model").fill(MODEL);
      }
      if (info.needsKey) {
        const field = form.getByLabel(`${info.label} API key`);
        // The key must never be readable on screen.
        await expect(field).toHaveAttribute("type", "password");
        await field.fill(KEY);
      }
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await expect(
        form.getByText(
          info.needsKey
            ? `Your ${info.label} key is saved`
            : `The assistant uses ${info.label} on this computer`,
        ),
      ).toBeVisible();
      if (info.needsKey) {
        await expect(form.getByLabel(`${info.label} API key`)).toHaveValue("");
      }
    });

    await test.step("ask on the Agent tab", async () => {
      await page.getByRole("link", { name: "Agent", exact: true }).click();
      await page.getByLabel("Your request").fill(PROMPT);
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await expect(
        page.getByText(`Live: the built-in assistant, using ${info.label}`),
      ).toBeVisible();
      await expect(page.locator("#digest-title")).toBeVisible({ timeout: TURN_TIMEOUT });
      await expect(page.locator("#digest-title")).not.toHaveText(/^It stopped/);
    });

    await test.step("the live view shows why, check, and the answer", async () => {
      const timeline = page.getByRole("list", { name: "Tool calls and memory actions" });
      await expect(timeline.getByText("Trace why a decision was made").first()).toBeVisible();
      // A finished check shows as its card: how many decisions it checked.
      await expect(timeline.getByText(/^Checked \d+ decisions?\./).first()).toBeVisible();
      const answer = page.locator('ol[aria-label="Tool calls and memory actions"] + p');
      await expect(answer).toContainText(/Stripe/i);
      await expect(answer).toContainText(/GitHub/i);
      await expect(answer).toContainText(/chang|edit|updat/i);
    });

    if (KEY !== "") {
      // The key went to the provider and nowhere else.
      expect([...sentTo]).toEqual([info.origin]);
    }
  });
});
