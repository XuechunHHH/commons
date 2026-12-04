import { defineProject } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.ts";

export default defineProject({
  resolve: sourceResolve,
  ssr: { resolve: sourceResolve },
  test: {
    name: "relay-worker",
    include: ["src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
