// The embedding model for "ask the project": all-MiniLM-L6-v2, run with
// onnxruntime-web and Tokenizers.js in the worker, as LLD-01 measured it.
// The model files come from this site's own origin (`MODEL_BASE`), and Vite
// bundles onnxruntime-web's WebAssembly binary into the site, so nothing is
// fetched from a third party at run time, so search works offline after the first load.
// When the files are missing, search falls back to keywords and says so.

import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-web/wasm";

/** The model's vector length. */
export const EMBEDDING_DIMENSIONS = 384;

/**
 * The most tokens the model reads, `[CLS]` and `[SEP]` included. The model
 * has 512 positions and fails on more; sentence-transformers trained it on 256,
 * so longer text is cut to its first 256 tokens.
 */
export const MAX_EMBED_TOKENS = 256;

/** Where the site serves the model files. `npm run assets -w apps/web` puts them there. */
export const MODEL_BASE = "/models/all-MiniLM-L6-v2/";

/** The model files, relative to MODEL_BASE. */
export const MODEL_FILES = {
  model: "model_quantized.onnx",
  tokenizer: "tokenizer.json",
  tokenizerConfig: "tokenizer_config.json",
} as const;

/** Turns text into a unit-length vector, or reports why it can't. */
export type Embedder = {
  /** Whether the model loaded, and why not if it didn't. Loads it on first call. */
  ready(): Promise<{ available: boolean; note: string | null }>;
  /** The embedding, or null when the model is not available. */
  embed(text: string): Promise<number[] | null>;
};

/** An embedder that never has a model. Tests and the keyword fallback use it. */
export const NO_EMBEDDER: Embedder = {
  ready: async () => ({ available: false, note: "The embedding model is not loaded." }),
  embed: async () => null,
};

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response;
}

/** The browser embedder. Loads the model once, on first use. */
export function browserEmbedder(): Embedder {
  let loading:
    | Promise<
        | { session: ort.InferenceSession; tokenizer: Tokenizer; note: null }
        | { session: null; tokenizer: null; note: string }
      >
    | undefined;
  const load = () => {
    loading ??= (async () => {
      try {
        const [model, tokenizerJson, tokenizerConfig] = await Promise.all([
          fetchOk(MODEL_BASE + MODEL_FILES.model).then((r) => r.arrayBuffer()),
          fetchOk(MODEL_BASE + MODEL_FILES.tokenizer).then((r) => r.json()),
          fetchOk(MODEL_BASE + MODEL_FILES.tokenizerConfig).then((r) => r.json()),
        ]);
        // Threads need cross-origin isolation, which a plain static host may not give.
        ort.env.wasm.numThreads = 1;
        const session = await ort.InferenceSession.create(new Uint8Array(model), {
          executionProviders: ["wasm"],
        });
        return { session, tokenizer: new Tokenizer(tokenizerJson, tokenizerConfig), note: null };
      } catch {
        return {
          session: null,
          tokenizer: null,
          note: "The embedding model isn't on this site, so search matches keywords.",
        };
      }
    })();
    return loading;
  };
  return {
    async ready() {
      const loaded = await load();
      return { available: loaded.session !== null, note: loaded.note };
    },
    async embed(text) {
      const loaded = await load();
      if (loaded.session === null) {
        return null;
      }
      const { session, tokenizer } = loaded;
      const { ids, mask } = truncateTokens(tokenizer.encode(text));
      const length = ids.length;
      const tensor = (values: number[]) =>
        new ort.Tensor("int64", BigInt64Array.from(values.map(BigInt)), [1, length]);
      const feeds: Record<string, ort.Tensor> = {
        input_ids: tensor(ids),
        attention_mask: tensor(mask),
      };
      if (session.inputNames.includes("token_type_ids")) {
        feeds.token_type_ids = tensor(new Array<number>(length).fill(0));
      }
      const output = await session.run(feeds);
      const hidden = output.last_hidden_state;
      if (hidden === undefined) {
        return null;
      }
      return meanPoolNormalize(hidden.data as Float32Array, length);
    },
  };
}

/**
 * Cuts an encoding to MAX_EMBED_TOKENS, keeping its last token (`[SEP]`) at
 * the end. Tokenizers.js ignores the truncation setting in tokenizer.json.
 */
export function truncateTokens(encoding: { ids: number[]; attention_mask: number[] }): {
  ids: number[];
  mask: number[];
} {
  const { ids, attention_mask: mask } = encoding;
  if (ids.length <= MAX_EMBED_TOKENS) {
    return { ids, mask };
  }
  const last = ids.length - 1;
  return {
    ids: [...ids.slice(0, MAX_EMBED_TOKENS - 1), ids[last] as number],
    mask: [...mask.slice(0, MAX_EMBED_TOKENS - 1), mask[last] as number],
  };
}

/** Mean pooling over the tokens, then L2 normalization, as sentence-transformers does. */
export function meanPoolNormalize(data: Float32Array, tokens: number): number[] {
  const pooled = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (let token = 0; token < tokens; token++) {
    for (let d = 0; d < EMBEDDING_DIMENSIONS; d++) {
      pooled[d] = (pooled[d] ?? 0) + (data[token * EMBEDDING_DIMENSIONS + d] ?? 0) / tokens;
    }
  }
  const norm = Math.hypot(...pooled) || 1;
  return pooled.map((value) => value / norm);
}
