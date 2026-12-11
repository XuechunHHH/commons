// Settings' "Test connection": one free request to the provider with the
// saved key, which lists the models the key can use. It tells apart a key
// that works, a key the provider rejects, and a request that never left the
// browser. The key goes only into the request to the provider's origin, and
// any message the provider sends back has the key masked.

import { type AssistantProvider, PROVIDER_INFO } from "../../shared/assistant";
import type { ConnectionCheck } from "../../shared/protocol";
import { ANTHROPIC_MODELS_PATH, anthropicHeaders } from "./anthropic";
import { ollamaModels, ollamaUnreachable } from "./ollama";
import { MAX_ERROR_TEXT, ProviderError, providerErrorText, readLimited, redact } from "./provider";

/** OpenAI's model list (https://platform.openai.com/docs/api-reference/models/list). */
export const OPENAI_MODELS_PATH = "/v1/models";

/** DeepSeek's model list (https://api-docs.deepseek.com/api/list-models). */
export const DEEPSEEK_MODELS_PATH = "/models";

/** How long the test waits for the provider before it counts as not reached. */
export const CHECK_TIMEOUT_MS = 15_000;

/** The largest model list that is read. A provider's list is tens of kilobytes. */
export const MAX_MODEL_LIST_BYTES = 1_000_000;

/** What the assistant says when the browser itself is offline. */
export function offlineText(): string {
  return "This browser is offline. Connect to the internet, then try again.";
}

/**
 * What the assistant says when a request to a provider never left the
 * browser while the browser is online. The site's policy allows the
 * provider's origin and the provider answers this site's preflight, so the
 * usual cause is an extension, a work network, or a VPN.
 */
export function blockedText(provider: AssistantProvider): string {
  const { label, origin } = PROVIDER_INFO[provider];
  return `Your browser couldn't reach ${label}. Something blocked the request before it left this browser: often an ad or privacy blocker, a work network, or a VPN. Try a private window with extensions off. Commons sends your key only to ${origin}.`;
}

/** Whether the browser says it is offline. A browser that can't tell counts as online. */
export function browserOffline(): boolean {
  return globalThis.navigator?.onLine === false;
}

/** The text for a request to `provider` that never reached it. */
export function unreachableText(provider: AssistantProvider): string {
  return browserOffline() ? offlineText() : blockedText(provider);
}

/** What the test needs: the saved provider, key, and model, and where to send the request. */
export type CheckOptions = {
  provider: AssistantProvider;
  key: string;
  model: string;
  origin: string;
  fetch: typeof fetch;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function request(options: CheckOptions): { url: string; headers: Record<string, string> } {
  const { provider, key, origin } = options;
  if (provider === "anthropic") {
    // One page of up to 1,000 models holds every model Anthropic lists.
    return { url: `${origin}${ANTHROPIC_MODELS_PATH}?limit=1000`, headers: anthropicHeaders(key) };
  }
  const path = provider === "openai" ? OPENAI_MODELS_PATH : DEEPSEEK_MODELS_PATH;
  return { url: `${origin}${path}`, headers: { authorization: `Bearer ${key}` } };
}

/** Lists the models the saved key can use, and says whether the saved model is one of them. */
export async function checkConnection(options: CheckOptions): Promise<ConnectionCheck> {
  const { provider, key, model } = options;
  const { label } = PROVIDER_INFO[provider];
  if (provider === "ollama") {
    return checkOllama(options);
  }
  const { url, headers } = request(options);
  let response: Response;
  try {
    response = await options.fetch(url, {
      method: "GET",
      headers,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, text: unreachableText(provider) };
  }
  if (!response.ok || response.body === null) {
    const message = await providerErrorText(response);
    // The provider's own message, with the key masked and cut short, as a turn shows it.
    const detail = redact(message ?? "it gave no reason.", key).slice(0, MAX_ERROR_TEXT);
    const text =
      response.status === 401 || response.status === 403
        ? `${label} rejected the key: ${detail}`
        : `${label} answered ${response.status}: ${detail}`;
    return { ok: false, text };
  }
  let ids: string[];
  try {
    const body = await readLimited(response.body, MAX_MODEL_LIST_BYTES);
    const parsed: unknown = body === null ? null : JSON.parse(body);
    if (!isObject(parsed) || !Array.isArray(parsed.data)) {
      throw new Error("not a model list");
    }
    ids = parsed.data.flatMap((item) =>
      isObject(item) && typeof item.id === "string" ? [item.id] : [],
    );
  } catch {
    return { ok: false, text: `${label} answered, but not with a model list. Try again later.` };
  }
  return ids.includes(model)
    ? { ok: true, text: `Connected. Your key works, and ${model} is available.` }
    : {
        ok: true,
        text: `Connected. Your key works, but ${model} isn't in your account's list. Pick another model.`,
      };
}

async function checkOllama(options: CheckOptions): Promise<ConnectionCheck> {
  const { model } = options;
  try {
    const models = await ollamaModels(options.fetch, options.origin);
    return models.some((found) => found.name === model && found.tools)
      ? { ok: true, text: `Connected. Ollama is running, and ${model} is available.` }
      : {
          ok: true,
          text: `Connected. Ollama is running, but it has no model named ${model} that can call tools. Pick another model.`,
        };
  } catch (error) {
    if (error instanceof ProviderError && error.network) {
      return { ok: false, text: ollamaUnreachable() };
    }
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }
}
