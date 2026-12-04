import { defineProject } from "vitest/config";
import { SOURCE_CONDITION } from "../../vitest.shared.ts";

// The shared conditions include "module", which makes the AWS SDK resolve to
// its bundler-only build. Node.js loads the SDK's Node build instead.
const resolve = { conditions: [SOURCE_CONDITION, "node", "development|production"] };

export default defineProject({
  resolve,
  ssr: { resolve },
  test: {
    name: "storage-s3",
    include: ["src/**/*.test.ts"],
  },
});
