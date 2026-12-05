// The built-in assistant's providers (LLD-09): who they are, where their API
// is, and the model each uses by default. The page shows these in the setup
// text, the worker calls the API at `origin`, and the site's Content Security
// Policy allows exactly these origins and no others.

/** The vendors the assistant can use. */
export const ASSISTANT_PROVIDERS = ["anthropic", "openai"] as const;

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
};

/**
 * Each provider the assistant can use. Where the values come from, read
 * Dec 4, 2026:
 * - Anthropic's model ids: https://platform.claude.com/docs/en/about-claude/models/overview
 *   (Claude Sonnet 5.5 is `claude-sonnet-5-5`).
 * - OpenAI's model ids: https://developers.openai.com/api/docs/models, which
 *   names GPT-6.2 Astra (`gpt-6.2-astra`) as the default starting point.
 */
export const PROVIDER_INFO: Record<AssistantProvider, ProviderInfo> = {
  anthropic: {
    label: "Anthropic",
    origin: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-5-5",
    defaultModelName: "Claude Sonnet 5.5",
    api: "Messages API",
  },
  openai: {
    label: "OpenAI",
    origin: "https://api.openai.com",
    defaultModel: "gpt-6.2-astra",
    defaultModelName: "GPT-6.2 Astra",
    api: "Responses API",
  },
};

/** Every origin the assistant may call: what the site's `connect-src` allows. */
export const ASSISTANT_API_ORIGINS: readonly string[] = Object.values(PROVIDER_INFO).map(
  (info) => info.origin,
);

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
