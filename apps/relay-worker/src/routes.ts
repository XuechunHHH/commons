// The Worker's front door: it routes `/v1/projects/<project>` WebSocket
// upgrades to that project's Durable Object, and answers nothing else. It
// never lists projects.

import { projectFromPath } from "@commons/core/sync";

/** The header the Worker uses to tell a Durable Object which project it serves. */
export const PROJECT_HEADER = "x-commons-project";

export interface RelayEnv {
  readonly RELAY: DurableObjectNamespace;
}

export async function handleRequest(request: Request, env: RelayEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/" && request.headers.get("Upgrade") === null) {
    return new Response("Commons relay\n", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const project = projectFromPath(url.pathname);
  if (project === undefined) {
    return new Response("Not found\n", { status: 404 });
  }
  if (request.headers.get("Upgrade") !== "websocket") {
    return new Response("Expected a WebSocket upgrade\n", { status: 426 });
  }
  const headers = new Headers(request.headers);
  headers.set(PROJECT_HEADER, project);
  const stub = env.RELAY.get(env.RELAY.idFromName(project));
  return stub.fetch(new Request(request.url, { headers }));
}
