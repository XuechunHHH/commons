// A Vite plugin that ships the license of every third-party component in the
// built site under /licenses/: one text file per package, and an index page.
// It collects the packages Rollup actually bundled, into the page and into the
// worker, so a new dependency can't ship without its license. A package that
// ships no license file needs an entry in LICENSE_FALLBACKS, or the build fails.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/** Where the licenses go in the built site. */
export const LICENSES_DIR = "licenses";

const APP_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(APP_DIR, "..", "..");

// The Apache License 2.0 text, from the repo's own LICENSE file.
const APACHE_TEXT = () => readFileSync(join(REPO_ROOT, "LICENSE"), "utf8");

const MIT_TEXT = (holder: string) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/**
 * License texts for packages that declare a license but ship no file, keyed
 * by package name. Each is the text of the license the package declares.
 */
const LICENSE_FALLBACKS: Record<string, () => string> = {
  "@relate/relate-wasm": APACHE_TEXT,
  "onnxruntime-web": () => MIT_TEXT("Microsoft Corporation"),
};

/**
 * Third-party code inside a package's binary, as its own notices file. Each
 * entry gets a page under /licenses/ and a link from the index.
 *
 * - Relate's WebAssembly build is made from Rust crates; Relate publishes
 *   their licenses and copyright notices as THIRDPARTY-NOTICES.md, copied
 *   here unchanged from its v1.5.0 release (apps/web/notices/).
 * - onnxruntime-web's npm package ships no notices file. Its WebAssembly
 *   binary includes Eigen (MPL-2.0) and other components, whose notices are
 *   onnxruntime's ThirdPartyNotices.txt at the same version, linked here.
 */
const THIRD_PARTY_NOTICES: Record<string, (version: string) => string> = {
  "@relate/relate-wasm": (version) => {
    const file = join(APP_DIR, "notices", `relate-${version}-THIRDPARTY-NOTICES.md`);
    if (!existsSync(file)) {
      throw new Error(
        `apps/web/notices has no third-party notices for Relate ${version}; copy THIRDPARTY-NOTICES.md from that release`,
      );
    }
    return readFileSync(file, "utf8");
  },
  "onnxruntime-web": (version) => `Third-party notices for onnxruntime-web ${version}

The WebAssembly binary of onnxruntime-web includes third-party components,
used unmodified under their own licenses. Among them:

- Eigen, MPL-2.0. Source: https://gitlab.com/libeigen/eigen
- RE2, BSD-3-Clause. Source: https://github.com/google/re2
- Abseil, Apache-2.0. Source: https://github.com/abseil/abseil-cpp
- Protocol Buffers, BSD-3-Clause. Source: https://github.com/protocolbuffers/protobuf

The npm package carries no notices file. The complete notices, with every
license text, are onnxruntime's own ThirdPartyNotices.txt for this version:

https://github.com/microsoft/onnxruntime/blob/v${version}/ThirdPartyNotices.txt
`,
};

/** Components the site serves that are not npm packages. */
const EXTRA_COMPONENTS = [
  {
    name: "all-MiniLM-L6-v2 (ONNX conversion Xenova/all-MiniLM-L6-v2)",
    version: "revision 751bff37",
    license: "Apache-2.0",
    file: "all-minilm-l6-v2.txt",
    text: () =>
      `The embedding model all-MiniLM-L6-v2 by sentence-transformers, in the ONNX conversion by Xenova, is used under the Apache License 2.0:\n\n${APACHE_TEXT()}`,
  },
];

type Component = {
  name: string;
  version: string;
  license: string;
  file: string;
  text: string;
  /** The page of third-party notices inside the component, if it has one. */
  notices?: { file: string; text: string };
};

const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

// The package a bundled module belongs to: the last node_modules segment.
function packageRoot(id: string): string | undefined {
  const path = id.split("?")[0] ?? id;
  const marker = `${sep}node_modules${sep}`;
  const at = path.lastIndexOf(marker);
  if (at === -1) {
    return undefined;
  }
  const rest = path.slice(at + marker.length).split(sep);
  const name = rest[0]?.startsWith("@") ? `${rest[0]}${sep}${rest[1]}` : rest[0];
  return name === undefined ? undefined : path.slice(0, at + marker.length) + name;
}

function readComponent(root: string): Component {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    name: string;
    version: string;
    license?: string;
  };
  const found = readdirSync(root).find((file) => LICENSE_FILE.test(file));
  const fallback = LICENSE_FALLBACKS[manifest.name];
  const notices = THIRD_PARTY_NOTICES[manifest.name];
  if (found === undefined && fallback === undefined) {
    throw new Error(
      `${manifest.name} ships no license file; add its license text to LICENSE_FALLBACKS in vite-licenses.ts`,
    );
  }
  return {
    name: manifest.name,
    version: manifest.version,
    license: manifest.license ?? "see the text",
    file: `${manifest.name.replace(/^@/, "").replace(/\//g, "-")}.txt`,
    text:
      found === undefined ? (fallback as () => string)() : readFileSync(join(root, found), "utf8"),
    ...(notices === undefined
      ? {}
      : {
          notices: {
            file: `${manifest.name.replace(/^@/, "").replace(/\//g, "-")}-third-party.txt`,
            text: notices(manifest.version),
          },
        }),
  };
}

const PAGE_CSS = `body{font:16px/1.6 ui-sans-serif,-apple-system,"Segoe UI",sans-serif;color:#1d1c1a;background:#faf9f6;max-width:760px;margin:64px auto;padding:0 24px}
h1{font-family:Georgia,serif;font-weight:500}
table{border-collapse:collapse;width:100%}
td,th{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid #e6e2da}
a{color:#8a3b20}
`;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function indexPage(components: Component[]): string {
  const rows = components
    .map(
      (c) =>
        `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.version)}</td><td><a href="./${escapeHtml(c.file)}">${escapeHtml(c.license)}</a></td><td>${c.notices === undefined ? "" : `<a href="./${escapeHtml(c.notices.file)}">Third-party notices</a>`}</td></tr>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Commons: open-source licenses</title>
<link rel="stylesheet" href="./licenses.css">
</head>
<body>
<h1>Open-source licenses</h1>
<p>Commons is Apache-2.0. The site includes these components, each under its own license.</p>
<table><thead><tr><th>Component</th><th>Version</th><th>License</th><th>Includes</th></tr></thead>
<tbody>
${rows}
</tbody></table>
<p><a href="/">Back to Commons</a></p>
</body>
</html>
`;
}

/**
 * The plugin, as a pair: `collect` goes in `worker.plugins` and `plugins`
 * both, and notes every bundled package; the main build then emits them all.
 */
export function licenses(): { collect: () => Plugin; emit: Plugin } {
  const roots = new Set<string>();
  const collect = (): Plugin => ({
    name: "commons-licenses-collect",
    apply: "build",
    generateBundle() {
      for (const id of this.getModuleIds()) {
        const root = packageRoot(id);
        if (root !== undefined && existsSync(join(root, "package.json"))) {
          roots.add(root);
        }
      }
    },
  });
  const emit: Plugin = {
    name: "commons-licenses-emit",
    apply: "build",
    enforce: "post",
    generateBundle() {
      for (const id of this.getModuleIds()) {
        const root = packageRoot(id);
        if (root !== undefined && existsSync(join(root, "package.json"))) {
          roots.add(root);
        }
      }
      const byName = new Map<string, Component>();
      for (const root of roots) {
        const component = readComponent(root);
        // Workspace packages are Commons itself, under its own license.
        if (!component.name.startsWith("@commons/")) {
          byName.set(component.name, component);
        }
      }
      const components: Component[] = [
        ...[...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
        ...EXTRA_COMPONENTS.map((extra) => ({ ...extra, text: extra.text() })),
      ];
      for (const component of components) {
        this.emitFile({
          type: "asset",
          fileName: `${LICENSES_DIR}/${component.file}`,
          source: component.text,
        });
        if (component.notices !== undefined) {
          this.emitFile({
            type: "asset",
            fileName: `${LICENSES_DIR}/${component.notices.file}`,
            source: component.notices.text,
          });
        }
      }
      this.emitFile({
        type: "asset",
        fileName: `${LICENSES_DIR}/index.html`,
        source: indexPage(components),
      });
      // A file, not a <style> tag, because the site's policy allows styles only from files.
      this.emitFile({ type: "asset", fileName: `${LICENSES_DIR}/licenses.css`, source: PAGE_CSS });
    },
  };
  return { collect, emit };
}
