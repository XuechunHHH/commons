// L1 tests of the clearer network error and of Settings' "Test connection":
// a fake fetch that throws (a blocked request), answers 401 (a rejected key),
// or lists models with and without the saved model.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTHROPIC_BROWSER_HEADER, PROVIDER_INFO } from "../../shared/assistant";
import { SAMPLE_ID } from "../../shared/sample";
import { startTestService } from "../test-support";
import { ANTHROPIC_MODELS_PATH } from "./anthropic";
import {
  blockedText,
  checkConnection,
  DEEPSEEK_MODELS_PATH,
  OPENAI_MODELS_PATH,
  offlineText,
} from "./check";
import { OLLAMA_SHOW_PATH, OLLAMA_TAGS_PATH } from "./ollama";
import { untilStopped } from "./service/test-support";
import { FAKE_KEY as KEY, TEST_SESSION as SESSION } from "./test-support";

const ORIGIN = "http://127.0.0.1:1";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Seen = { url: string; init: RequestInit | undefined };

/** A fetch that answers every request with `answer`, and records each request. */
function fakeFetch(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return answer();
  };
  return { fetcher, seen };
}

/** A fetch that fails as a browser's does when an extension or network blocks the request. */
function blocked() {
  return fakeFetch(() => {
    throw new TypeError("Failed to fetch");
  });
}

describe("A request that never reaches the provider", () => {
  it("says what blocks it, and where the key goes, in a few short sentences", () => {
    const text = blockedText("openai");
    expect(text).toBe(
      "Your browser couldn't reach OpenAI. Something blocked the request before it left this browser: often an ad or privacy blocker, a work network, or a VPN. Try a private window with extensions off. Commons sends your key only to https://api.openai.com.",
    );
  });

  it("ends a turn with the blocked text, or says the browser is offline", async () => {
    const { fetcher } = blocked();
    const { service, notices } = await startTestService({
      assistant: { fetch: fetcher, origins: { openai: ORIGIN } },
    });
    await service.handle("saveAssistant", { provider: "openai", key: KEY, model: null });
    await service.handle("assistantStart", { project: SAMPLE_ID, session: SESSION, prompt: "Hi" });
    expect((await untilStopped(notices)).at(-1)).toMatchObject({
      reason: "error",
      error: blockedText("openai"),
    });
    vi.stubGlobal("navigator", { onLine: false });
    const other = "1b0c5a6e-4d0e-4a59-9a43-6b1f2c3d4e5f";
    await service.handle("assistantStart", { project: SAMPLE_ID, session: other, prompt: "Hi" });
    expect((await untilStopped(notices, other)).at(-1)).toMatchObject({
      reason: "error",
      error: offlineText(),
    });
  });
});

describe("Test connection", () => {
  const check = (provider: "openai" | "anthropic" | "deepseek", fetcher: typeof fetch) =>
    checkConnection({
      provider,
      key: KEY,
      model: PROVIDER_INFO[provider].defaultModel,
      origin: ORIGIN,
      fetch: fetcher,
    });

  it("says the key works when the default model is listed", async () => {
    const { fetcher, seen } = fakeFetch(() =>
      Response.json({ object: "list", data: [{ id: "gpt-6.2-astra" }, { id: "other" }] }),
    );
    expect(await check("openai", fetcher)).toEqual({
      ok: true,
      text: "Connected. Your key works, and gpt-6.2-astra is available.",
    });
    expect(seen[0]?.url).toBe(`${ORIGIN}${OPENAI_MODELS_PATH}`);
    expect(seen[0]?.init).toMatchObject({
      method: "GET",
      credentials: "omit",
      headers: { authorization: `Bearer ${KEY}` },
    });
  });

  it("says when the default model isn't in the account's list", async () => {
    const { fetcher, seen } = fakeFetch(() => Response.json({ data: [{ id: "deepseek-v4-pro" }] }));
    expect(await check("deepseek", fetcher)).toEqual({
      ok: true,
      text: "Connected. Your key works, but deepseek-flash isn't in your account's list. Pick another model.",
    });
    expect(seen[0]?.url).toBe(`${ORIGIN}${DEEPSEEK_MODELS_PATH}`);
  });

  it("asks Anthropic with the headers the assistant's turns use", async () => {
    const { fetcher, seen } = fakeFetch(() =>
      Response.json({ data: [{ id: "claude-sonnet-5-5" }], has_more: false }),
    );
    expect((await check("anthropic", fetcher)).ok).toBe(true);
    expect(seen[0]?.url).toBe(`${ORIGIN}${ANTHROPIC_MODELS_PATH}?limit=1000`);
    expect(seen[0]?.init?.headers).toMatchObject({
      "x-api-key": KEY,
      [ANTHROPIC_BROWSER_HEADER]: "true",
    });
  });

  it("shows the provider's reason for a rejected key, with the key masked", async () => {
    const { fetcher } = fakeFetch(() =>
      Response.json(
        {
          error: { message: `Incorrect API key provided: ${KEY}.`, type: "invalid_request_error" },
        },
        { status: 401 },
      ),
    );
    const result = await check("openai", fetcher);
    expect(result).toEqual({
      ok: false,
      text: "OpenAI rejected the key: Incorrect API key provided: [key].",
    });
    expect(result.text).not.toContain(KEY);
  });

  it("says what blocks a request that never left the browser, or that it is offline", async () => {
    expect(await check("openai", blocked().fetcher)).toEqual({
      ok: false,
      text: blockedText("openai"),
    });
    vi.stubGlobal("navigator", { onLine: false });
    expect(await check("openai", blocked().fetcher)).toEqual({ ok: false, text: offlineText() });
  });

  it("names a provider's other error and an answer that isn't a model list", async () => {
    const busy = fakeFetch(() =>
      Response.json({ error: { message: "Overloaded." } }, { status: 529 }),
    );
    expect((await check("anthropic", busy.fetcher)).text).toBe(
      "Anthropic answered 529: Overloaded.",
    );
    const odd = fakeFetch(() => new Response("<html>"));
    expect(await check("openai", odd.fetcher)).toEqual({
      ok: false,
      text: "OpenAI answered, but not with a model list. Try again later.",
    });
  });

  it("runs through the worker with the saved key and model, for Ollama too", async () => {
    const seen: Seen[] = [];
    // OpenAI answers with its list, and Ollama with one model that can't call tools.
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      if (String(input).endsWith(OLLAMA_TAGS_PATH)) {
        return Response.json({ models: [{ name: "gemma9:2b" }] });
      }
      if (String(input).endsWith(OLLAMA_SHOW_PATH)) {
        return Response.json({ capabilities: ["completion"] });
      }
      return Response.json({ data: [{ id: "gpt-6.2-astra" }] });
    };
    const { service } = await startTestService({
      assistant: { fetch: fetcher, origins: { openai: ORIGIN, ollama: ORIGIN } },
    });
    await expect(service.handle("checkAssistant", {})).rejects.toThrow("Save a provider first");
    await service.handle("saveAssistant", { provider: "openai", key: KEY, model: "gpt-mini" });
    expect(await service.handle("checkAssistant", {})).toEqual({
      ok: true,
      text: "Connected. Your key works, but gpt-mini isn't in your account's list. Pick another model.",
    });
    expect(seen[0]?.init?.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    await service.handle("saveAssistant", { provider: "ollama", key: "", model: null });
    expect(await service.handle("checkAssistant", {})).toEqual({
      ok: true,
      text: `Connected. Ollama is running, but it has no model named ${PROVIDER_INFO.ollama.defaultModel} that can call tools. Pick another model.`,
    });
    expect(seen.at(-2)?.url).toBe(`${ORIGIN}${OLLAMA_TAGS_PATH}`);
  });
});
