// Builds the published CLI into dist/: one ES module, dist/cli.js, that holds
// the CLI and the workspace packages it imports (@commons/core), which are not
// on npm. Every other import stays an import: Node.js built-ins, and the npm
// packages in this package's "dependencies", which npm installs beside it.
// The build fails on an import of any other package, so the published package
// can never need something it does not declare.
//
// `npm pack` and `npm publish` run this as the prepack script. It empties
// dist/ first, so the tarball holds the bundle and nothing tsc left there.
// `node scripts/bundle.mjs <dir>` builds into <dir> instead, for the tests.

import { chmod, readFile, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const APP = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(APP, "dist");
/** The prefix of the workspace packages, which the bundle includes. */
const WORKSPACE_SCOPE = "@commons/";
/** The export condition that points at a workspace package's TypeScript source. */
const SOURCE_CONDITION = "@commons/source";
/** Owner, group, and others may read and run the CLI; only the owner may write it. */
const EXECUTABLE_MODE = 0o755;

/**
 * The npm package an import names: "a" for "a/b", "@s/a" for "@s/a/b".
 * @param {string} specifier
 * @returns {string}
 */
export function packageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

/**
 * Empties `outDir`, builds cli.js in it, and returns the file's path.
 * @param {string} [outDir]
 * @returns {Promise<string>}
 */
export async function bundleCli(outDir = DIST) {
  const cli = join(outDir, "cli.js");
  const manifest = JSON.parse(await readFile(join(APP, "package.json"), "utf8"));
  /** @type {Set<string>} */
  const dependencies = new Set(Object.keys(manifest.dependencies ?? {}));
  for (const name of dependencies) {
    if (name.startsWith(WORKSPACE_SCOPE)) {
      throw new Error(`${name} is a workspace package; bundle it, do not list it in dependencies`);
    }
  }
  const builtins = new Set(builtinModules);
  /** @type {import("esbuild").Plugin} */
  const externals = {
    name: "commons-externals",
    setup(builder) {
      builder.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.path.startsWith("node:") || builtins.has(args.path)) {
          return { path: args.path, external: true };
        }
        if (args.path.startsWith(WORKSPACE_SCOPE)) {
          return undefined;
        }
        const name = packageName(args.path);
        if (dependencies.has(name)) {
          return { path: args.path, external: true };
        }
        return {
          errors: [{ text: `${name} is imported but is not in this package's dependencies` }],
        };
      });
    },
  };
  await rm(outDir, { recursive: true, force: true });
  await build({
    entryPoints: [join(APP, "src", "cli.ts")],
    outfile: cli,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    conditions: [SOURCE_CONDITION],
    minify: false,
    sourcemap: false,
    legalComments: "inline",
    logLevel: "warning",
    plugins: [externals],
  });
  await chmod(cli, EXECUTABLE_MODE);
  return cli;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2] === undefined ? DIST : resolve(process.argv[2]);
  console.log(`Built ${await bundleCli(outDir)}`);
}
