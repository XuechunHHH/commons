import { defineConfig } from "vitest/config";
import { sourceResolve } from "./vitest.shared.ts";

export default defineConfig({
  resolve: sourceResolve,
  ssr: { resolve: sourceResolve },
  test: {
    projects: [
      {
        resolve: sourceResolve,
        ssr: { resolve: sourceResolve },
        test: { name: "scripts", include: ["scripts/test/**/*.test.mjs"] },
      },
      "packages/*/vitest.config.ts",
      "apps/*/vitest.config.ts",
    ],
  },
});
