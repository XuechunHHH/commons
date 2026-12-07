# Third-party notices

Commons uses the components below. Each one is used under its own license, and copies of those licenses ship with any build that includes the component.

| Component | Used for | License |
|---|---|---|
| [Relate](https://github.com/relatedb/relate) | The graph database, in the browser (WebAssembly) and in Node.js (dev dependency of `@commons/core`, which takes a store from its caller; runtime in the apps) | Apache-2.0. Its WebAssembly build includes Rust crates under MIT, Apache-2.0, BSD-3-Clause, 0BSD, ISC, BSL-1.0, CC0-1.0, CDLA-Permissive-2.0, Unicode-3.0, and Zlib; their notices ship at `/licenses/` (`apps/web/notices/relate-1.5.0-THIRDPARTY-NOTICES.md`). |
| [zod](https://github.com/colinhacks/zod) | Validating events and the agent tools' arguments in `@commons/core`, settings, templates, and tool arguments in `apps/daemon`, and the built-in assistant's tool arguments in the web app's worker | MIT |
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
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (`onnxruntime-web`) | Runs the embedding model in the web app's worker, and in the benchmark in `packages/bench`. Its WebAssembly binary ships with the site. | MIT. Its WebAssembly binary includes, unmodified, components such as Protocol Buffers and RE2 (BSD-3-Clause), Abseil, ONNX, and FlatBuffers (Apache-2.0), nlohmann/json, Microsoft GSL, and SafeInt (MIT), and Eigen (MPL-2.0). ONNX Runtime's own ThirdPartyNotices.txt for 1.31.1 ships at `/licenses/` (`apps/web/notices/onnxruntime-web-1.31.1-THIRDPARTY-NOTICES.md`). |
| [Tokenizers.js](https://github.com/huggingface/tokenizers.js) (`@huggingface/tokenizers`) | Tokenizes text for the embedding model, in the web app's worker and the benchmark | Apache-2.0 |
| [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2), ONNX conversion [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2) | The embedding model for "ask the project". Not committed: `npm run assets -w apps/web` downloads it once at a pinned revision, checked by SHA-256, and the site serves it from its own origin. The benchmark downloads it at run time. | Apache-2.0 |
| [libsodium.js](https://github.com/jedisct1/libsodium.js) (`libsodium-wrappers-sumo`, `libsodium-sumo`), a build of [libsodium](https://github.com/jedisct1/libsodium) | Signing, encryption, hashing, and key derivation, in the browser, in Node.js, and in the Worker relay, which ships its WebAssembly as a separate file | ISC |
| [React](https://github.com/facebook/react) (`react`, `react-dom`, `scheduler`) | The web app's interface in `apps/web` | MIT |
| [Newsreader](https://github.com/productiontype/Newsreader), packaged by [Fontsource](https://github.com/fontsource/font-files) (`@fontsource-variable/newsreader`) | The serif display face of the web app, served with the site | OFL-1.1 (the font) |
| [Vite](https://github.com/vitejs/vite) and [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react) | Builds and serves the web app (dev dependency) | MIT |
| [happy-dom](https://github.com/capricorn86/happy-dom) | The DOM for the web app's component tests (dev dependency) | MIT |
| [Testing Library](https://github.com/testing-library) (`@testing-library/react`, `@testing-library/dom`, `@testing-library/user-event`) | The web app's component tests (dev dependency) | MIT |
| [Playwright Test](https://github.com/microsoft/playwright) (`@playwright/test`) | The web app's browser tests (dev dependency) | Apache-2.0 |
| [axe-core](https://github.com/dequelabs/axe-core) and [@axe-core/playwright](https://github.com/dequelabs/axe-core-npm) | The accessibility scan in the web app's browser tests (dev dependency, never in a build) | MPL-2.0 |

The web app's built-in assistant calls Anthropic's Messages API or OpenAI's Responses API from the browser, with plain `fetch` and the visitor's own key. It uses no SDK from either provider, and each provider's API is used under that provider's own terms.

`commons run` also starts an agent's ACP adapter, which is not a dependency of Commons and does not ship with it. The first time the person runs that agent, `npm ci` installs it from the public npm registry into `~/.commons/adapters`, from the lockfile in `apps/daemon/adapters/<agent>`. The adapters are [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) (Apache-2.0, which uses Anthropic's Claude Agent SDK under Anthropic's own terms) and [codex-acp](https://github.com/agentclientprotocol/codex-acp) (Apache-2.0).

The built web app lists every component it bundles, with each license's full text, at `/licenses/`. Every dependency is listed here in the same change that adds it. Runtime dependencies ship with a build. Dev dependencies, marked "(dev dependency)", are used only to build and test, and are listed for reference.
