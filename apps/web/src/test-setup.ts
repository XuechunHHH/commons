// Runs before every web test. Component tests opt into a DOM with
// `// @vitest-environment happy-dom`; this file only cleans up after them.

import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  if (typeof document !== "undefined") {
    cleanup();
  }
});
