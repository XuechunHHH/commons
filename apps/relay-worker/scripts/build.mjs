// Builds the Worker into dist/: worker.js (the Worker and everything it
// imports, as one ES module) and libsodium.wasm. `wrangler deploy` uploads
// these two files as they are (wrangler.toml sets no_bundle), and the local
// test runs the same files in workerd.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const APP = fileURLToPath(new URL("..", import.meta.url));
export const DIST = join(APP, "dist");
const SHIM = join(APP, "src", "sodium-shim.ts");
/** The start of libsodium's embedded WebAssembly: "\0asm" in base64. */
const WASM_MARKER = '("AGFzbQ';

/**
 * Builds the Worker. Returns the paths of the two files.
 * @returns {Promise<{ worker: string, wasm: string }>}
 */
export async function buildWorker() {
  await mkdir(DIST, { recursive: true });
  const wasm = join(DIST, "libsodium.wasm");
  /** @type {import("esbuild").Plugin} */
  const sodium = {
    name: "commons-sodium",
    setup(builder) {
      // libsodium-wrappers imports the Emscripten module; give it the shim.
      builder.onResolve({ filter: /^libsodium-sumo$/ }, (args) =>
        args.pluginData === "real" ? undefined : { path: SHIM },
      );
      // The shim imports the real module under another name.
      builder.onResolve({ filter: /^libsodium-sumo-original$/ }, async (args) => {
        const wrappers = await builder.resolve("libsodium-wrappers-sumo", {
          kind: "import-statement",
          resolveDir: args.resolveDir,
        });
        const real = await builder.resolve("libsodium-sumo", {
          kind: "import-statement",
          resolveDir: dirname(wrappers.path),
          pluginData: "real",
        });
        return { path: real.path, pluginData: "real" };
      });
      // Move the embedded WebAssembly out into its own file.
      builder.onLoad({ filter: /libsodium-sumo\.mjs$/ }, async (args) => {
        const source = await readFile(args.path, "utf8");
        const start = source.indexOf(WASM_MARKER);
        if (start < 0) {
          throw new Error("libsodium's embedded WebAssembly was not found");
        }
        const from = start + 2;
        const to = source.indexOf('"', from);
        await writeFile(wasm, Buffer.from(source.slice(from, to), "base64"));
        return { contents: source.slice(0, from) + source.slice(to), loader: "js" };
      });
    },
  };
  const worker = join(DIST, "worker.js");
  await build({
    entryPoints: [join(APP, "src", "entry.ts")],
    outfile: worker,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    mainFields: ["module", "main"],
    conditions: ["@commons/source", "workerd", "worker", "import"],
    external: ["./libsodium.wasm"],
    minify: false,
    legalComments: "inline",
    logLevel: "warning",
    plugins: [sodium],
  });
  return { worker, wasm };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { worker, wasm } = await buildWorker();
  console.log(`Built ${worker} and ${wasm}`);
}
