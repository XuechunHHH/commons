import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig, type Plugin } from "vite";
import { ASSISTANT_API_ORIGINS } from "./src/shared/assistant";
import { DEFAULT_RELAY_URL } from "./src/shared/relay";
import { licenses } from "./vite-licenses";

/**
 * The Content Security Policy of the built site. Scripts, workers, styles,
 * the model, and fonts come only from the site itself.
 *
 * - `wasm-unsafe-eval` lets Relate and onnxruntime-web compile WebAssembly;
 *   it does not allow eval of JavaScript.
 * - `connect-src` adds the hosted relay (LLD-04); `ws://127.0.0.1:*` for the
 *   Commons daemon's local live view (LLD-03) and a relay run on this
 *   computer; and the built-in assistant's two provider APIs (LLD-09), which
 *   get only the visitor's own key and requests. A relay the person names in
 *   Settings elsewhere needs the site's policy to allow it, so self-hosters
 *   build with their relay here. No other origin can be fetched.
 * - `frame-ancestors 'none'` keeps other sites from framing the app. It works
 *   only as an HTTP header, which the preview server and `_headers` send.
 *
 * The meta tag repeats the policy for hosts that can't set headers. It is
 * added at build time only, because the dev server injects an inline script
 * for hot reload.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${DEFAULT_RELAY_URL} ws://127.0.0.1:* ${ASSISTANT_API_ORIGINS.join(" ")}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** The headers every response of the built site gets. */
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}; frame-ancestors 'none'`,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function contentSecurityPolicy(): Plugin {
  return {
    name: "commons-csp",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: CONTENT_SECURITY_POLICY },
        injectTo: "head-prepend",
      },
    ],
    // `_headers`: the format static hosts such as Cloudflare Pages and Netlify read.
    generateBundle() {
      const lines = Object.entries(SECURITY_HEADERS).map(([name, value]) => `  ${name}: ${value}`);
      this.emitFile({ type: "asset", fileName: "_headers", source: `/*\n${lines.join("\n")}\n` });
    },
  };
}

const license = licenses();

// The dev server and preview bind to 127.0.0.1 only. The worker and the
// WebAssembly packages are ES modules, and Relate and onnxruntime-web load
// their own .wasm files, so Vite must not pre-bundle them.
export default defineConfig({
  plugins: [react(), contentSecurityPolicy(), license.collect(), license.emit],
  resolve: { conditions: ["@commons/source", ...defaultClientConditions] },
  server: { host: "127.0.0.1", port: 5173, fs: { allow: ["../.."] } },
  preview: { host: "127.0.0.1", port: 4173, headers: SECURITY_HEADERS },
  worker: { format: "es", plugins: () => [license.collect()] },
  optimizeDeps: { exclude: ["@relate/relate-wasm", "onnxruntime-web"] },
  build: { target: "es2022", sourcemap: true },
});
