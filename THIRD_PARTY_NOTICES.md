# Third-party notices

Commons uses the components below. Each one is used under its own license, and copies of those licenses ship with any build that includes the component.

| Component | Used for | License |
|---|---|---|
| [Relate](https://github.com/relatedb/relate) | The graph database, in the browser (WebAssembly) and in Node.js (dev dependency of `@commons/core`, which takes a store from its caller; runtime in the apps) | Apache-2.0 |
| [zod](https://github.com/colinhacks/zod) | Validating events in `@commons/core`, and settings, templates, and tool arguments in `apps/daemon` | MIT |
| [koffi](https://github.com/Koromix/koffi) | Loads the native Relate library for `@relate/relate` in Node.js (dev dependency of `@commons/core`; runtime in `apps/daemon`). It declares an install script, which never runs because `.npmrc` sets `ignore-scripts=true`; its prebuilt binary comes from the `@koromix/koffi-<platform>` package instead. | MIT |
| [AWS SDK for JavaScript v3](https://github.com/aws/aws-sdk-js-v3) (`@aws-sdk/client-s3` and the `@aws-sdk/*`, `@aws/lambda-invoke-store`, and `@smithy/*` packages it uses) | The S3-compatible snapshot storage plugin in `@commons/storage-s3` | Apache-2.0 |
| [bowser](https://github.com/bowser-js/bowser) | Browser detection inside the AWS SDK, used by `@commons/storage-s3` | MIT |
| [tslib](https://github.com/microsoft/tslib) | TypeScript runtime helpers inside the AWS SDK, used by `@commons/storage-s3` | 0BSD |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/sdk`) | The MCP server in `apps/daemon`. Its own dependencies (such as ajv, express, hono, and zod-to-json-schema) are MIT, ISC, BSD-2-Clause, or BSD-3-Clause. | MIT |
| [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) (`@agentclientprotocol/sdk`) | The ACP client in `apps/daemon` that runs agent sessions | Apache-2.0 |
| [ws](https://github.com/websockets/ws) | The live view WebSocket in `apps/daemon`, and the relay's WebSocket server in `apps/relay` | MIT |
| [@types/ws](https://github.com/DefinitelyTyped/DefinitelyTyped) | Types for ws in `apps/daemon` and `apps/relay` (dev dependency) | MIT |
| [workerd](https://github.com/cloudflare/workerd) (`workerd` and its `@cloudflare/workerd-<platform>` binary packages) | Runs the Cloudflare Worker relay locally in its tests, in `apps/relay-worker` (dev dependency). It declares an install script, which never runs because `.npmrc` sets `ignore-scripts=true`; its binary comes from the platform package instead. | Apache-2.0 |
| [esbuild](https://github.com/evanw/esbuild) (`esbuild` and its `@esbuild/<platform>` binary packages) | Bundles the Worker relay in `apps/relay-worker` (dev dependency). Its install script never runs, as for workerd. | MIT |
| [workers-types](https://github.com/cloudflare/workerd/tree/main/types) (`@cloudflare/workers-types`) | Types for the Workers runtime in `apps/relay-worker` (dev dependency) | MIT OR Apache-2.0 |
| [fast-check](https://github.com/dubzzz/fast-check) | Property tests in `@commons/core` (dev dependency) | MIT |
| [pure-rand](https://github.com/dubzzz/pure-rand) | Random numbers for fast-check (dev dependency) | MIT |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (`onnxruntime-web`) | Runs the embedding model in the browser. Used by the benchmark in `packages/bench` so far. | MIT |
| [Tokenizers.js](https://github.com/huggingface/tokenizers.js) (`@huggingface/tokenizers`) | Tokenizes text for the embedding model. Used by the benchmark in `packages/bench` so far. | Apache-2.0 |
| [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), ONNX conversion [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2) | The embedding model, downloaded at run time and not committed. Used by the benchmark in `packages/bench` so far. | Apache-2.0 |
| [libsodium.js](https://github.com/jedisct1/libsodium.js) (`libsodium-wrappers-sumo`, `libsodium-sumo`), a build of [libsodium](https://github.com/jedisct1/libsodium) | Signing, encryption, hashing, and key derivation, in the browser, in Node.js, and in the Worker relay, which ships its WebAssembly as a separate file | ISC |

`commons run` also starts an agent's ACP adapter, which is not a dependency of Commons and does not ship with it. The first time the person runs that agent, `npm ci` installs it from the public npm registry into `~/.commons/adapters`, from the lockfile in `apps/daemon/adapters/<agent>`. The adapters are [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) (Apache-2.0, which uses Anthropic's Claude Agent SDK under Anthropic's own terms) and [codex-acp](https://github.com/agentclientprotocol/codex-acp) (Apache-2.0).

Every dependency is listed here in the same change that adds it. Runtime dependencies ship with a build. Dev dependencies, marked "(dev dependency)", are used only to build and test, and are listed for reference.
