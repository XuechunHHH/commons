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

/** Each provider the assistant can use. */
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
