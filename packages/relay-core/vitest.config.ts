import { defineProject } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.ts";

export default defineProject({
  resolve: sourceResolve,
  ssr: { resolve: sourceResolve },
  test: {
    name: "relay-core",
    include: ["src/**/*.test.ts"],
  },
});
