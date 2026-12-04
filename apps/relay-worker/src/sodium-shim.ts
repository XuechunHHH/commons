// Loads libsodium inside the Workers runtime. The build (scripts/build.mjs)
// points libsodium-wrappers' import of `libsodium-sumo` here.
//
// Two things differ from Node.js and browsers. The runtime refuses to
// compile WebAssembly from bytes at run time, so the build extracts
// libsodium's WebAssembly into `libsodium.wasm`, which the runtime compiles
// when the Worker loads, and Emscripten's `instantiateWasm` hook uses it.
// And the runtime refuses random numbers at global scope, where
// libsodium-wrappers starts loading, so loading waits until a handler calls
// `releaseSodium`.

// @ts-expect-error: the build resolves this to libsodium-sumo's ES module.
import factory from "libsodium-sumo-original";
// @ts-expect-error: the build marks this as a compiled WebAssembly module.
import wasmModule from "./libsodium.wasm";

type EmscriptenImports = Record<string, unknown>;
type Instantiated = (instance: WebAssembly.Instance, module: WebAssembly.Module) => void;

let release: () => void = () => undefined;
const released = new Promise<void>((resolve) => {
  release = resolve;
});

/** Lets libsodium load. Call it at the start of every handler; later calls do nothing. */
export function releaseSodium(): void {
  release();
}

/** Stands in for libsodium-sumo's default export, the Emscripten module factory. */
// biome-ignore lint/style/noDefaultExport: libsodium-wrappers imports the factory as a default export.
export default function loadSodium(options: Record<string, unknown>): Promise<unknown> {
  return released.then(() =>
    (factory as (options: Record<string, unknown>) => Promise<unknown>)({
      ...options,
      instantiateWasm(imports: EmscriptenImports, done: Instantiated) {
        void WebAssembly.instantiate(
          wasmModule as WebAssembly.Module,
          imports as WebAssembly.Imports,
        ).then((instance) => done(instance, wasmModule as WebAssembly.Module));
        return {};
      },
    }),
  );
}
