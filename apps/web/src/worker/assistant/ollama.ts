// Ollama on this computer: which models it has, whether each can call tools,
// which the assistant needs, and whether it runs on Ollama's cloud. Ollama's
// own API answers: `GET /api/tags` lists the models and marks a cloud one
// with `remote_host`, and `POST /api/show` gives a model's capabilities
// (https://docs.ollama.com/api/tags, https://docs.ollama.com/api/show).
//
// Whatever listens on Ollama's port is only another process on this
// computer, so its answers are checked: each request has a time limit, each
// body a size limit, and only model names the settings accept are kept.

import { MODEL_ID_PATTERN } from "../../shared/assistant";
import { ProviderError } from "./provider";

export const OLLAMA_TAGS_PATH = "/api/tags";
export const OLLAMA_SHOW_PATH = "/api/show";

/** The most models Settings lists. */
export const MAX_OLLAMA_MODELS = 50;

/** How long Settings waits for one answer from Ollama before it counts as not answering. */
export const OLLAMA_TIMEOUT_MS = 5_000;

/** The largest answer from Ollama that is read. Fifty models' list is a few kilobytes. */
export const MAX_OLLAMA_RESPONSE_BYTES = 1_000_000;

/**
 * One model Ollama has. `cloud` is true for a model Ollama runs on its own
 * cloud service, which gets the request and the project data the assistant
 * reads: Ollama marks one with `remote_host`, and names it with a `cloud` tag
 * (https://docs.ollama.com/cloud).
 */
export type OllamaModel = { name: string; tools: boolean; cloud: boolean };

/** A model name Ollama gives its cloud models, such as `gpt-oss:120b-cloud`. */
const CLOUD_NAME = /[-:]cloud$/;

const REQUEST = { credentials: "omit", referrerPolicy: "no-referrer" } as const;

/** Reads a body as text, up to `limit` bytes. */
async function readLimited(body: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ProviderError(null, "Ollama sent an answer too large to read.");
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function json(fetcher: typeof fetch, url: string, init?: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...REQUEST,
      ...init,
      signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
    });
  } catch {
    // Not running, started without this site in OLLAMA_ORIGINS, or too slow: the browser
    // can't tell which.
    throw new ProviderError(null, "Ollama couldn't be reached.", true);
  }
  if (!response.ok || response.body === null) {
    throw new ProviderError(response.status, `Ollama answered ${response.status}.`);
  }
  let text: string;
  try {
    text = await readLimited(response.body, MAX_OLLAMA_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ProviderError) {
      throw error;
    }
    throw new ProviderError(null, "Ollama couldn't be reached.", true);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError(null, "Ollama sent an answer that is not JSON.");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRemote(host: unknown): boolean {
  return typeof host === "string" && host !== "";
}

/** Whether Ollama says `name` can call tools, and whether it runs on Ollama's cloud. */
async function describe(
  fetcher: typeof fetch,
  origin: string,
  name: string,
  listedRemote: boolean,
): Promise<OllamaModel> {
  const shown = await json(fetcher, `${origin}${OLLAMA_SHOW_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: name }),
  });
  const capabilities = isObject(shown) ? shown.capabilities : undefined;
  return {
    name,
    tools: Array.isArray(capabilities) && capabilities.includes("tools"),
    cloud:
      listedRemote || (isObject(shown) && isRemote(shown.remote_host)) || CLOUD_NAME.test(name),
  };
}

/** The models Ollama has, each with whether it can call tools and runs on its cloud. */
export async function ollamaModels(fetcher: typeof fetch, origin: string): Promise<OllamaModel[]> {
  const tags = await json(fetcher, `${origin}${OLLAMA_TAGS_PATH}`);
  if (!isObject(tags) || !Array.isArray(tags.models)) {
    throw new ProviderError(null, "Ollama sent a model list in a shape it doesn't use.");
  }
  // Only names the settings would accept: anything else can't be saved, and isn't shown.
  const listed = tags.models
    .filter(isObject)
    .filter(
      (model): model is Record<string, unknown> & { name: string } =>
        typeof model.name === "string" && MODEL_ID_PATTERN.test(model.name),
    )
    .slice(0, MAX_OLLAMA_MODELS);
  // One model Ollama can't describe (half pulled, or removed since the list) doesn't hide the rest:
  // it is listed as one the assistant can't use. Only a network failure means Ollama is unreachable.
  return Promise.all(
    listed.map(async (model) => {
      const remote = isRemote(model.remote_host);
      try {
        return await describe(fetcher, origin, model.name, remote);
      } catch (error) {
        if (error instanceof ProviderError && error.network) {
          throw error;
        }
        return { name: model.name, tools: false, cloud: remote || CLOUD_NAME.test(model.name) };
      }
    }),
  );
}

/**
 * What a turn tells the person when Ollama's chat endpoint refuses the model:
 * Ollama answers 400 "... does not support tools" for a model that can't
 * call them, and 404 for one it doesn't have. Null for any other error.
 */
export function ollamaRefusal(error: ProviderError, model: string): string | null {
  if (error.status === 404) {
    return `${model} isn't on this computer. Run "ollama pull ${model}", or pick a model it has in Settings.`;
  }
  if (error.status === 400 && /does not support tools/i.test(error.message)) {
    return `${model} can't call tools, and the assistant needs them. Pick a model marked "tools" in Settings.`;
  }
  return null;
}
