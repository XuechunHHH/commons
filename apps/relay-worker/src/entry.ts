// The Worker's entry module. The Workers runtime requires the fetch handler
// as the default export and each Durable Object class as a named export.

import { handleRequest, type RelayEnv } from "./routes.js";

export { RelayRegistry } from "./registry.js";
export { RelayProjectObject } from "./relay-object.js";

// biome-ignore lint/style/noDefaultExport: the Workers runtime reads the handler from the default export.
export default {
  fetch: (request: Request, env: RelayEnv) => handleRequest(request, env),
} satisfies ExportedHandler<RelayEnv>;
