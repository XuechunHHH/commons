// The built-in assistant's providers (LLD-09): who they are, where their API
// is, and the model each uses by default. The page shows these in the setup
// text, the worker calls the API at `origin`, and the site's Content Security
// Policy allows exactly these origins and no others.

/** The vendors the assistant can use. */
export const ASSISTANT_PROVIDERS = ["anthropic", "openai", "deepseek", "ollama"] as const;

/** One of ASSISTANT_PROVIDERS. */
export type AssistantProvider = (typeof ASSISTANT_PROVIDERS)[number];

/** What the setup text and the worker need to know about one provider. */
export type ProviderInfo = {
  /** The provider's name, as the setup text shows it. */
  label: string;
  /** The API origin. The key is sent here and nowhere else. */
  origin: string;
  /** The model used when the person hasn't picked one. */
  defaultModel: string;
  /** The default model's name, as the provider writes it. */
  defaultModelName: string;
  /** The API the assistant calls, as the setup text names it. */
  api: string;
  /** Whether it takes an API key. Ollama runs on this computer and takes none. */
  needsKey: boolean;
};

/**
 * Each provider the assistant can use. Where the values come from, read
 * Dec 4, 2026:
 * - Anthropic's model ids: https://platform.claude.com/docs/en/about-claude/models/overview
 *   (Claude Sonnet 5.5 is `claude-sonnet-5-5`).
 * - OpenAI's model ids: https://developers.openai.com/api/docs/models, which
 *   names GPT-6.2 Astra (`gpt-6.2-astra`) as the default starting point.
 *
 * Read Dec 8, 2026:
 * - DeepSeek's model ids: https://api-docs.deepseek.com/quick_start/pricing,
 *   which says to use `deepseek-flash` (DeepSeek V4.1 Flash; `deepseek-v4-pro`
 *   is the larger one). The older `deepseek-chat` and `deepseek-reasoner` were
 *   aliases due to end on 2026-07-24 (https://api-docs.deepseek.com/updates).
 *   Its API answers a browser's CORS preflight from this site's origin.
 * - Ollama's model: `mimo-v2.6:9b` (https://ollama.com/library/mimo-v2.6) is
 *   tagged for tools and is under 9 GB. Settings lists the models Ollama has.
 */
export const PROVIDER_INFO: Record<AssistantProvider, ProviderInfo> = {
  anthropic: {
    label: "Anthropic",
    origin: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-5-5",
    defaultModelName: "Claude Sonnet 5.5",
    api: "Messages API",
    needsKey: true,
  },
  openai: {
    label: "OpenAI",
    origin: "https://api.openai.com",
    defaultModel: "gpt-6.2-astra",
    defaultModelName: "GPT-6.2 Astra",
    api: "Responses API",
    needsKey: true,
  },
  deepseek: {
    label: "DeepSeek",
    origin: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    defaultModelName: "DeepSeek V4.1 Flash",
    api: "Chat Completions API",
    needsKey: true,
  },
  ollama: {
    label: "Ollama",
    origin: "http://127.0.0.1:11434",
    defaultModel: "mimo-v2.6:9b",
    defaultModelName: "MiMo V2.6 Distill Qwen 9B",
    api: "OpenAI-compatible Chat Completions API",
    needsKey: false,
  },
};

/**
 * The variable that lets Ollama answer this site: Ollama accepts a browser
 * page only from the origins it lists (https://docs.ollama.com/faq).
 */
export const OLLAMA_ORIGINS_VAR = "OLLAMA_ORIGINS";

/**
 * The variable that sets Ollama's context length. Ollama gives 4K tokens on a
 * computer with less than 24 GiB of video memory, and says agents need at
 * least 64,000 (https://docs.ollama.com/context-length). The assistant's
 * tools and the project data it reads don't fit in 4K, and Ollama's
 * OpenAI-compatible API can't ask for more.
 */
export const OLLAMA_CONTEXT_VAR = "OLLAMA_CONTEXT_LENGTH";

/** The context length the assistant asks Ollama to be started with. */
export const OLLAMA_CONTEXT_LENGTH = 64_000;

/** Ollama's FAQ, which says how to set its variables on each system. */
export const OLLAMA_FAQ_URL = "https://docs.ollama.com/faq";

/** What Ollama must be started with to answer this site: `OLLAMA_ORIGINS=<site>`. */
export function ollamaOriginsSetting(site: string): string {
  return `${OLLAMA_ORIGINS_VAR}=${site}`;
}

/**
 * DeepSeek's privacy policy (read Dec 8, 2026, last updated Feb 10, 2026). It
 * says DeepSeek stores personal data in the People's Republic of China.
 */
export const DEEPSEEK_PRIVACY_URL =
  "https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html";

/** Every origin the assistant may call: what the site's `connect-src` allows. */
export const ASSISTANT_API_ORIGINS: readonly string[] = Object.values(PROVIDER_INFO).map(
  (info) => info.origin,
);

/** Whether the assistant can run: a provider is picked, with a key if it takes one. */
export function assistantOn<T extends { provider: AssistantProvider | null; hasKey: boolean }>(
  settings: T,
): settings is T & { provider: AssistantProvider } {
  return (
    settings.provider !== null && (settings.hasKey || !PROVIDER_INFO[settings.provider].needsKey)
  );
}

/** The longest model id the settings accept. */
export const MAX_MODEL_ID_LENGTH = 100;

/** The shape of a model id the settings accept, such as `claude-sonnet-5-5`. */
export const MODEL_ID_PATTERN = new RegExp(
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,${MAX_MODEL_ID_LENGTH - 1}}$`,
);

/** The longest request a person can type into the assistant. */
export const MAX_PROMPT_LENGTH = 4000;

/** The model a provider uses: the one picked in settings, or its default. */
export function modelOf(provider: AssistantProvider, model: string | null): string {
  return model ?? PROVIDER_INFO[provider].defaultModel;
}

/**
 * The Anthropic API version the requests are written for. 2026-10-21 rejects
 * sampling parameters, which the assistant never sends:
 * https://platform.claude.com/docs/en/api/versioning and
 * https://platform.claude.com/docs/en/api/migration-2026-10-21
 */
export const ANTHROPIC_VERSION = "2026-10-21";

/**
 * The header with which Anthropic lets a browser page call its API with the
 * visitor's own key (CORS): https://platform.claude.com/docs/en/api/overview
 */
export const ANTHROPIC_BROWSER_HEADER = "anthropic-dangerous-direct-browser-access";
