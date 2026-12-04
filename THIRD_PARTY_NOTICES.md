# Third-party notices

Commons uses the components below. Each one is used under its own license, and copies of those licenses ship with any build that includes the component.

| Component | Used for | License |
|---|---|---|
| [Relate](https://github.com/relatedb/relate) | The graph database, in the browser (WebAssembly) and in Node.js (dev dependency of `@commons/core`, which takes a store from its caller; runtime in the apps) | Apache-2.0 |
| [zod](https://github.com/colinhacks/zod) | Validating events in `@commons/core` | MIT |
| [koffi](https://github.com/Koromix/koffi) | Loads the native Relate library for `@relate/relate` in Node.js (dev dependency of `@commons/core` today; runtime for the daemon later). It declares an install script, which never runs because `.npmrc` sets `ignore-scripts=true`; its prebuilt binary comes from the `@koromix/koffi-<platform>` package instead. | MIT |
| [AWS SDK for JavaScript v3](https://github.com/aws/aws-sdk-js-v3) (`@aws-sdk/client-s3` and the `@aws-sdk/*`, `@aws/lambda-invoke-store`, and `@smithy/*` packages it uses) | The S3-compatible snapshot storage plugin in `@commons/storage-s3` | Apache-2.0 |
| [bowser](https://github.com/bowser-js/bowser) | Browser detection inside the AWS SDK, used by `@commons/storage-s3` | MIT |
| [tslib](https://github.com/microsoft/tslib) | TypeScript runtime helpers inside the AWS SDK, used by `@commons/storage-s3` | 0BSD |
| [fast-check](https://github.com/dubzzz/fast-check) | Property tests in `@commons/core` (dev dependency) | MIT |
| [pure-rand](https://github.com/dubzzz/pure-rand) | Random numbers for fast-check (dev dependency) | MIT |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (`onnxruntime-web`) | Runs the embedding model in the browser. Used by the benchmark in `packages/bench` so far. | MIT |
| [Tokenizers.js](https://github.com/huggingface/tokenizers.js) (`@huggingface/tokenizers`) | Tokenizes text for the embedding model. Used by the benchmark in `packages/bench` so far. | Apache-2.0 |
| [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), ONNX conversion [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2) | The embedding model, downloaded at run time and not committed. Used by the benchmark in `packages/bench` so far. | Apache-2.0 |
| [libsodium.js](https://github.com/jedisct1/libsodium.js) (`libsodium-wrappers-sumo`, `libsodium-sumo`), a build of [libsodium](https://github.com/jedisct1/libsodium) | Signing, encryption, hashing, and key derivation, in the browser and in Node.js | ISC |

Every dependency is listed here in the same change that adds it. Runtime dependencies ship with a build. Dev dependencies, marked "(dev dependency)", are used only to build and test, and are listed for reference.
