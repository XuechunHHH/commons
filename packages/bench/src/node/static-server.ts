// A static file server for the browser runs. It listens on 127.0.0.1 only,
// on a port the OS picks, answers GET and HEAD only, and serves only files
// under the folders it is given.

import { createReadStream, type Stats, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";

export const LOOPBACK = "127.0.0.1";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".rl": "application/octet-stream",
};

/** URL prefix (starting and ending with "/") to a folder on disk. */
export type Mounts = Record<string, string>;

/** The file a URL path maps to, or undefined when it is outside every mount. */
export function resolveMounted(mounts: Mounts, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) {
    return undefined;
  }
  for (const [prefix, folder] of Object.entries(mounts)) {
    if (!decoded.startsWith(prefix)) {
      continue;
    }
    const root = resolve(folder);
    const file = resolve(root, `.${sep}${decoded.slice(prefix.length)}`);
    if (file.startsWith(root + sep)) {
      return file;
    }
  }
  return undefined;
}

/**
 * The file's stats, or undefined when it cannot be read: missing, a name
 * too long for the file system (ENAMETOOLONG), a path through a file
 * (ENOTDIR), or no permission. `statSync` throws for all but the first
 * even with `throwIfNoEntry: false`, which used to crash the server.
 */
function statOrUndefined(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

export interface RunningServer {
  origin: string;
  close(): Promise<void>;
}

export async function startStaticServer(options: {
  mounts: Mounts;
  index: string;
}): Promise<RunningServer> {
  const server: Server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end();
      return;
    }
    const urlPath = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = urlPath === "/" ? options.index : resolveMounted(options.mounts, urlPath);
    const stats = file === undefined ? undefined : statOrUndefined(file);
    if (file === undefined || stats === undefined || !stats.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      "content-length": stats.size,
      "cache-control": "no-store",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const stream = createReadStream(file);
    // A file that vanishes or cannot be read after the stat ends the response, not the process.
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, LOOPBACK, () => done());
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://${LOOPBACK}:${port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}
