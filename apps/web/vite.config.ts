import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig, type Plugin } from "vite";
import { APP_FOLDER, VIDEO_EMBED_URL } from "./src/landing/config";
import { landingPolicy } from "./src/landing/policy";
import { ASSISTANT_API_ORIGINS } from "./src/shared/assistant";
import { DEFAULT_RELAY_URL } from "./src/shared/relay";
import { licenses } from "./vite-licenses";

/** The policy's directives, with `connect-src` given by the caller. */
function policy(connect: string): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * The Content Security Policy of the built site's pages. Scripts, workers,
 * styles, the model, and fonts come only from the site itself.
 *
 * - `wasm-unsafe-eval` lets Relate and onnxruntime-web compile WebAssembly;
 *   it does not allow eval of JavaScript.
 * - `connect-src` adds `ws://127.0.0.1:*`, the Commons daemon's local live
 *   view (LLD-03), and nothing else. The page never calls the relay or a
 *   model provider: the worker does (WORKER_CONTENT_SECURITY_POLICY).
 * - `frame-ancestors 'none'` keeps other sites from framing the app. It works
 *   only as an HTTP header, which the preview server and `_headers` send.
 *
 * The meta tag repeats the policy for hosts that can't set headers. It is
 * added at build time only, because the dev server injects an inline script
 * for hot reload.
 */
export const CONTENT_SECURITY_POLICY = policy("'self' ws://127.0.0.1:*");

/**
 * The relay the build syncs through by default: the hosted one, or the one
 * `VITE_COMMONS_RELAY_URL` names (L3 and self-hosted builds), which the
 * worker reads too.
 */
const RELAY_ORIGIN = process.env.VITE_COMMONS_RELAY_URL || DEFAULT_RELAY_URL;

/**
 * The policy of the worker's script. A dedicated worker takes its policy
 * from its own script's response, not from the page, so only the worker may
 * reach the relay (LLD-04), a relay on this computer (`ws://127.0.0.1:*`),
 * and the built-in assistant's two provider APIs (LLD-09), which get only
 * the visitor's own key and requests. Sync runs in the worker, so the page
 * needs none of them. A relay the person names in Settings elsewhere needs a
 * build with that relay here. On a host that can't set headers, the worker
 * has no policy and its code calls only these origins.
 */
export const WORKER_CONTENT_SECURITY_POLICY = policy(
  `'self' ${RELAY_ORIGIN} ws://127.0.0.1:* ${ASSISTANT_API_ORIGINS.join(" ")}`,
);

/**
 * The landing page's policy (LLD-09, src/landing/policy.ts): tighter than
 * the app's, with `frame-src` for the video's origin only, or none while
 * there is no video.
 */
export const LANDING_CONTENT_SECURITY_POLICY = landingPolicy(VIDEO_EMBED_URL);

/** The landing page's policy as a header, which also keeps other sites from framing it. */
export const LANDING_HEADER_POLICY = `${LANDING_CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`;

/** The landing page's paths: `/` and the file behind it. */
export const LANDING_PATHS: readonly string[] = ["/", "/index.html"];

/** The path of the worker's script in the built site. */
export const WORKER_SCRIPT_PATH = /^\/assets\/worker-[\w-]+\.js$/;

/** The headers every response of the built site gets. */
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** The headers of one path: the worker's script gets the worker's policy. */
export function headersFor(path: string): Record<string, string> {
  if (WORKER_SCRIPT_PATH.test(path)) {
    return { ...SECURITY_HEADERS, "Content-Security-Policy": WORKER_CONTENT_SECURITY_POLICY };
  }
  if (LANDING_PATHS.includes(path)) {
    return {
      ...SECURITY_HEADERS,
      "Content-Security-Policy": LANDING_HEADER_POLICY,
    };
  }
  return SECURITY_HEADERS;
}

function contentSecurityPolicy(): Plugin {
  return {
    name: "commons-csp",
    apply: "build",
    transformIndexHtml: (_html, context) => [
      {
        tag: "meta",
        attrs: {
          "http-equiv": "Content-Security-Policy",
          content: LANDING_PATHS.includes(context.path)
            ? LANDING_CONTENT_SECURITY_POLICY
            : CONTENT_SECURITY_POLICY,
        },
        injectTo: "head-prepend",
      },
    ],
    // `_headers`: the format static hosts such as Cloudflare Pages and Netlify
    // read. `! Name` detaches the site-wide header before the worker's own.
    generateBundle() {
      const lines = Object.entries(SECURITY_HEADERS).map(([name, value]) => `  ${name}: ${value}`);
      const own = (path: string, csp: string) => [
        path,
        "  ! Content-Security-Policy",
        `  Content-Security-Policy: ${csp}`,
      ];
      const rules = [
        "/*",
        ...lines,
        ...own("/assets/worker-*", WORKER_CONTENT_SECURITY_POLICY),
        ...LANDING_PATHS.flatMap((path) => own(path, LANDING_HEADER_POLICY)),
      ];
      this.emitFile({ type: "asset", fileName: "_headers", source: `${rules.join("\n")}\n` });
    },
  };
}

/** The built file behind a path: a folder's path means its index.html. */
function builtFile(path: string): string {
  const relative = decodeURIComponent(path).replace(/^\/+/, "");
  const file = relative === "" || relative.endsWith("/") ? `${relative}index.html` : relative;
  return fileURLToPath(new URL(`./dist/${file}`, import.meta.url));
}

/** The preview server sends each path's headers, as the static host does. */
function previewHeaders(): Plugin {
  return {
    name: "commons-preview-headers",
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = (request.url ?? "/").split("?")[0] ?? "/";
        // As Cloudflare Pages does, a folder's address without its slash redirects to it.
        if (path === APP_FOLDER) {
          response.statusCode = 308;
          response.setHeader("Location", `${APP_FOLDER}/`);
          response.end();
          return;
        }
        for (const [name, value] of Object.entries(headersFor(path))) {
          response.setHeader(name, value);
        }
        // Like Cloudflare Pages, a path the site doesn't have gets 404.html
        // with status 404, under the site-wide headers.
        if (!existsSync(builtFile(path))) {
          response.statusCode = 404;
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(readFileSync(builtFile("/404.html")));
          return;
        }
        next();
      });
    },
  };
}

const license = licenses();

// The dev server and preview bind to 127.0.0.1 only. The worker and the
// WebAssembly packages are ES modules, and Relate and onnxruntime-web load
// their own .wasm files, so Vite must not pre-bundle them.
export default defineConfig({
  plugins: [react(), contentSecurityPolicy(), previewHeaders(), license.collect(), license.emit],
  resolve: { conditions: ["@commons/source", ...defaultClientConditions] },
  server: { host: "127.0.0.1", port: 5173, fs: { allow: ["../.."] } },
  preview: { host: "127.0.0.1", port: 4173 },
  // The worker's script is `assets/worker-<hash>.js`, the one file `_headers`
  // gives the worker's policy (WORKER_SCRIPT_PATH). No page chunk is named so.
  worker: {
    format: "es",
    plugins: () => [license.collect()],
    rollupOptions: { output: { entryFileNames: "assets/worker-[hash].js" } },
  },
  optimizeDeps: { exclude: ["@relate/relate-wasm", "onnxruntime-web"] },
  // Three pages: the landing page at `/`, the app at `/app/` (LLD-09), and the 404 page.
  appType: "mpa",
  build: {
    target: "es2022",
    sourcemap: true,
    rollupOptions: {
      input: {
        landing: fileURLToPath(new URL("./index.html", import.meta.url)),
        app: fileURLToPath(new URL("./app/index.html", import.meta.url)),
        notFound: fileURLToPath(new URL("./404.html", import.meta.url)),
      },
      output: {
        // Stable, readable names: React gets its own chunk, shared by every page.
        manualChunks: (id) =>
          /node_modules\/(react|react-dom|scheduler)\//.test(id) ? "react" : undefined,
        chunkFileNames: "assets/[name]-[hash].js",
      },
    },
  },
});
