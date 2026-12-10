// The folder of the npm package @commons-memory/cli, which holds package.json
// and adapters/. This file sits one level under it, in src/ or in tsc's dist/.
// The published package bundles everything into dist/cli.js, also one level
// under it, and esbuild gives every bundled module the URL of that file, so
// the same path holds there too. Code that needs a file of the package starts
// from here rather than from its own import.meta.url.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package folder, with a trailing separator. */
export const PACKAGE_DIR = fileURLToPath(new URL("../", import.meta.url));

/** The package's version, from its package.json. */
export const PACKAGE_VERSION = (
  JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")) as { version: string }
).version;
