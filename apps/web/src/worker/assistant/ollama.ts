// Ollama on this computer: which models it has, and whether a model can call
// tools, which the assistant needs. Ollama's own API answers both:
// `GET /api/tags` lists the models, and `POST /api/show` gives a model's
// capabilities (https://docs.ollama.com/api/tags, https://docs.ollama.com/api/show).

import { ProviderError } from "./provider";

export const OLLAMA_TAGS_PATH = "/api/tags";
export const OLLAMA_SHOW_PATH = "/api/show";

/** The most models Settings lists. */
export const MAX_OLLAMA_MODELS = 50;

/** One model Ollama has. */
export type OllamaModel = { name: string; tools: boolean };

const REQUEST = { credentials: "omit", referrerPolicy: "no-referrer" } as const;

async function json(fetcher: typeof fetch, url: string, init?: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, { ...REQUEST, ...init });
  } catch {
    // Not running, or started without this site in OLLAMA_ORIGINS: the browser can't tell which.
    throw new ProviderError(null, "Ollama couldn't be reached.", true);
  }
  if (!response.ok) {
    throw new ProviderError(response.status, `Ollama answered ${response.status}.`);
  }
  return response.json();
}

/** Whether Ollama says `model` can call tools. Throws when Ollama doesn't have it. */
export async function ollamaCanCallTools(
  fetcher: typeof fetch,
  origin: string,
  model: string,
): Promise<boolean> {
  try {
    const shown = (await json(fetcher, `${origin}${OLLAMA_SHOW_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    })) as { capabilities?: unknown };
    return Array.isArray(shown.capabilities) && shown.capabilities.includes("tools");
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) {
      throw new ProviderError(
        404,
        `${model} isn't on this computer. Run "ollama pull ${model}", or pick a model it has in Settings.`,
      );
    }
    throw error;
  }
}

/** The models Ollama has, each with whether it can call tools. */
export async function ollamaModels(fetcher: typeof fetch, origin: string): Promise<OllamaModel[]> {
  const tags = (await json(fetcher, `${origin}${OLLAMA_TAGS_PATH}`)) as {
    models?: { name?: unknown }[];
  };
  const names = (tags.models ?? [])
    .map((model) => model.name)
    .filter((name): name is string => typeof name === "string")
    .slice(0, MAX_OLLAMA_MODELS);
  return Promise.all(
    names.map(async (name) => ({ name, tools: await ollamaCanCallTools(fetcher, origin, name) })),
  );
}
