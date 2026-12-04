# Third-party notices

Commons uses the components below. Each one is used under its own license, and copies of those licenses ship with any build that includes the component.

| Component | Used for | License |
|---|---|---|
| [Relate](https://github.com/relatedb/relate) | The graph database, in the browser (WebAssembly) and in Node.js | Apache-2.0 |
| [zod](https://github.com/colinhacks/zod) | Validating events in `@commons/core` | MIT |
| [koffi](https://github.com/Koromix/koffi) | Loads the native Relate library for `@relate/relate` in Node.js. Its prebuilt binaries work without its install script. | MIT |
| [fast-check](https://github.com/dubzzz/fast-check) | Property tests in `@commons/core` (dev dependency) | MIT |
| [pure-rand](https://github.com/dubzzz/pure-rand) | Random numbers for fast-check (dev dependency) | MIT |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (`onnxruntime-web`) | Runs the embedding model in the browser. Used by the benchmark in `packages/bench` so far. | MIT |
| [Tokenizers.js](https://github.com/huggingface/tokenizers.js) (`@huggingface/tokenizers`) | Tokenizes text for the embedding model. Used by the benchmark in `packages/bench` so far. | Apache-2.0 |
| [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), ONNX conversion [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2) | The embedding model, downloaded at run time and not committed. Used by the benchmark in `packages/bench` so far. | Apache-2.0 |

Every runtime dependency is listed here in the same change that adds it. Dev dependencies are not listed, because they do not ship.
