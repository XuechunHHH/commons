import react from "@vitejs/plugin-react";
import { defineProject } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.ts";

export default defineProject({
  plugins: [react()],
  resolve: sourceResolve,
  ssr: { resolve: sourceResolve },
  test: {
    name: "web",
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
    setupFiles: ["src/test-setup.ts"],
  },
});
