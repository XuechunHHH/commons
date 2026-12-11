import { defineConfig, devices } from "@playwright/test";

/** The preview server's port. It binds 127.0.0.1 only. */
export const PREVIEW_PORT = 4180;

/**
 * The local relay's port. L3 builds the site with this relay as its default
 * (VITE_COMMONS_RELAY_URL), and its invite links open the local preview
 * (VITE_COMMONS_SITE_URL), so browser tests never reach the hosted relay or site.
 */
export const RELAY_PORT = 8791;

// L3 tests run against the production build, served by Vite's preview server
// on 127.0.0.1. Run `npm run assets -w apps/web` first so the embedding model
// is on the site; without it, search falls back to keywords and the vector
// assertions are skipped.
export default defineConfig({
  testDir: "e2e",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PREVIEW_PORT}`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // ASSISTANT_REAL_SITE points the opt-in real-provider spec at a deployed
  // site, which needs no local relay or build.
  webServer: process.env.ASSISTANT_REAL_SITE
    ? []
    : [
        {
          // apps/relay, the Node relay, in memory, on 127.0.0.1.
          // It also builds apps/daemon, whose `commons run` the live view spec starts.
          command: `npx tsc -b ../relay ../daemon && node ../relay/dist/cli.js --host 127.0.0.1 --port ${RELAY_PORT}`,
          port: RELAY_PORT,
          reuseExistingServer: false,
          timeout: 120_000,
        },
        {
          command: `npx vite build && npx vite preview --host 127.0.0.1 --port ${PREVIEW_PORT} --strictPort`,
          url: `http://127.0.0.1:${PREVIEW_PORT}`,
          env: {
            VITE_COMMONS_RELAY_URL: `ws://127.0.0.1:${RELAY_PORT}`,
            VITE_COMMONS_SITE_URL: `http://127.0.0.1:${PREVIEW_PORT}`,
          },
          reuseExistingServer: false,
          timeout: 120_000,
        },
      ],
});
