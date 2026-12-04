# Third-party notices

Commons uses the components below. Each one is used under its own license, and copies of those licenses ship with any build that includes the component.

| Component | Used for | License |
|---|---|---|
| [Relate](https://github.com/relatedb/relate) | The graph database, in the browser (WebAssembly) and in Node.js | Apache-2.0 |
| [zod](https://github.com/colinhacks/zod) | Validating events in `@commons/core` | MIT |
| [koffi](https://github.com/Koromix/koffi) | Loads the native Relate library for `@relate/relate` in Node.js. Its prebuilt binaries work without its install script. | MIT |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/sdk`) | The MCP server in `apps/daemon`. Its own dependencies (such as ajv, express, hono, and zod-to-json-schema) are MIT, ISC, BSD-2-Clause, or BSD-3-Clause. | MIT |
| [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) (`@agentclientprotocol/sdk`) | The ACP client in `apps/daemon` that runs agent sessions | Apache-2.0 |
| [ws](https://github.com/websockets/ws) | The live view WebSocket in `apps/daemon` | MIT |
| [fast-check](https://github.com/dubzzz/fast-check) | Property tests in `@commons/core` (dev dependency) | MIT |
| [pure-rand](https://github.com/dubzzz/pure-rand) | Random numbers for fast-check (dev dependency) | MIT |

`commons run` also starts an agent's ACP adapter, which is not a dependency of Commons and does not ship with it: npx fetches it from npm the first time the person runs that agent. The adapters are [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) (Apache-2.0, which uses Anthropic's Claude Agent SDK under Anthropic's own terms) and [codex-acp](https://github.com/agentclientprotocol/codex-acp) (Apache-2.0).

Every runtime dependency is listed here in the same change that adds it. Dev dependencies are not listed, because they do not ship.
