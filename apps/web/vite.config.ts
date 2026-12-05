import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig, type Plugin } from "vite";
import { ASSISTANT_API_ORIGINS } from "./src/shared/assistant";

/**
 * The Content Security Policy of the built site. Scripts, workers, the model,
 * and fonts come only from the site itself, and nothing can be fetched from
 * any other origin, except the built-in assistant's two provider APIs
 * (LLD-09), which get only the visitor's own key and requests.
 * `wasm-unsafe-eval` lets Relate and onnxruntime-web
 * compile WebAssembly; it does not allow eval of JavaScript. It is added at
 * build time only, because the dev server injects an inline script for hot reload.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' ${ASSISTANT_API_ORIGINS.join(" ")}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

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
  };
}

// The dev server and preview bind to 127.0.0.1 only. The worker and the
// WebAssembly packages are ES modules, and Relate and onnxruntime-web load
// their own .wasm files, so Vite must not pre-bundle them.
export default defineConfig({
  plugins: [react(), contentSecurityPolicy()],
  resolve: { conditions: ["@commons/source", ...defaultClientConditions] },
  server: { host: "127.0.0.1", port: 5173, fs: { allow: ["../.."] } },
  preview: { host: "127.0.0.1", port: 4173 },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@relate/relate-wasm", "onnxruntime-web"] },
  build: { target: "es2022", sourcemap: true },
});
