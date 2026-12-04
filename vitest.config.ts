import { defineConfig } from "vitest/config";

// Each package's vitest.config.ts sets its own resolve conditions. The scripts
// project tests plain Node scripts and imports no workspace package.
export default defineConfig({
  test: {
    projects: [
      { test: { name: "scripts", include: ["scripts/test/**/*.test.mjs"] } },
      "packages/*/vitest.config.ts",
      "apps/*/vitest.config.ts",
    ],
  },
});
