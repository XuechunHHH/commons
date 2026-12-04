import { defineProject } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.ts";

export default defineProject({
  resolve: sourceResolve,
  ssr: { resolve: sourceResolve },
  test: {
    name: "bench",
    include: ["src/**/*.test.ts"],
    // The smoke test forks the compiled bench, so it needs more than the default 5 s.
    testTimeout: 60_000,
  },
});
