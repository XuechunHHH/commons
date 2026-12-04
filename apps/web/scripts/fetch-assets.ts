// Puts the embedding model, which the site serves from its own origin but the
// repo doesn't commit, under public/models/all-MiniLM-L6-v2/ (git-ignored).
// It downloads each file once from Hugging Face at a pinned revision and
// checks it against a SHA-256 hash. The browser then loads the model from the
// site, never from a third party, so search works offline after the first
// visit. Run `npm run assets -w apps/web` before `npm run build -w apps/web`.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The model and the revision LLD-01 measured. Apache-2.0. */
export const MODEL = "Xenova/all-MiniLM-L6-v2";
export const MODEL_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";

/** Each file's path in the model repo, the name it is served as, and its SHA-256. */
export const MODEL_FILES = [
  {
    path: "onnx/model_quantized.onnx",
    name: "model_quantized.onnx",
    sha256: "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
  },
  {
    path: "tokenizer.json",
    name: "tokenizer.json",
    sha256: "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  },
  {
    path: "tokenizer_config.json",
    name: "tokenizer_config.json",
    sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  },
] as const;

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MODEL_DIR = join(APP_DIR, "public", "models", "all-MiniLM-L6-v2");

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchModel(): Promise<void> {
  mkdirSync(MODEL_DIR, { recursive: true });
  for (const file of MODEL_FILES) {
    const target = join(MODEL_DIR, file.name);
    if (existsSync(target) && sha256(readFileSync(target)) === file.sha256) {
      console.log(`Have ${file.name}.`);
      continue;
    }
    const url = `https://huggingface.co/${MODEL}/resolve/${MODEL_REVISION}/${file.path}`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Downloading ${file.path} failed with HTTP ${response.status}.`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const hash = sha256(bytes);
    if (hash !== file.sha256) {
      throw new Error(`${file.path} has SHA-256 ${hash}, not the pinned ${file.sha256}.`);
    }
    writeFileSync(target, bytes);
    console.log(`Downloaded ${file.name}, ${bytes.byteLength} bytes.`);
  }
}

await fetchModel();
