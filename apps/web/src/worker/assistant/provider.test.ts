// L1 tests of what every provider client shares: the byte budget of one
// response, and how much of a failed response's body is read.

import { describe, expect, it } from "vitest";
import {
  type ConversationOptions,
  MAX_ERROR_BODY_BYTES,
  MAX_RESPONSE_BYTES,
  post,
  RESPONSE_TOO_LARGE,
  responseBudget,
  utf8Length,
} from "./provider";

/** Options for `post` whose fetch answers with `response`. */
function answering(response: () => Response): ConversationOptions {
  return {
    key: "sk-fake",
    model: "m",
    system: "s",
    prompt: "p",
    tools: [],
    endpoint: "http://127.0.0.1:1/v1/messages",
    fetch: async () => response(),
  };
}

/** A body that sends `chunks` copies of `chunk`, and counts how many were pulled. */
function countedBody(chunk: string, chunks: number) {
  const bytes = new TextEncoder().encode(chunk);
  const counted = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counted.pulled === chunks) {
        controller.close();
        return;
      }
      counted.pulled++;
      controller.enqueue(bytes);
    },
    cancel() {
      counted.cancelled = true;
    },
  });
  return { body, counted };
}

describe("utf8Length", () => {
  it("counts what TextEncoder writes, for every width of character", () => {
    for (const text of ["", "ascii", "é", "日本語", "😀", "a😀é日", "\u{10ffff}"]) {
      expect(utf8Length(text)).toBe(new TextEncoder().encode(text).byteLength);
    }
  });
});

describe("responseBudget", () => {
  it("allows exactly MAX_RESPONSE_BYTES across pieces, and refuses one byte more", () => {
    const spend = responseBudget();
    spend("a".repeat(MAX_RESPONSE_BYTES - 1));
    spend("b");
    expect(() => spend("c")).toThrow(RESPONSE_TOO_LARGE);
  });

  it("counts bytes, not characters", () => {
    const spend = responseBudget();
    // Each of these characters is 3 bytes in UTF-8.
    spend("日".repeat(Math.floor(MAX_RESPONSE_BYTES / 3)));
    expect(() => spend("日")).toThrow(RESPONSE_TOO_LARGE);
  });

  it("gives each response its own budget", () => {
    responseBudget()("a".repeat(MAX_RESPONSE_BYTES));
    expect(() => responseBudget()("a".repeat(MAX_RESPONSE_BYTES))).not.toThrow();
  });
});

describe("post", () => {
  const signal = new AbortController().signal;

  it("shows the provider's message from a small error body", async () => {
    const options = answering(() =>
      Response.json({ error: { message: "bad model" } }, { status: 400 }),
    );
    await expect(post(options, {}, {}, signal)).rejects.toMatchObject({
      status: 400,
      message: "The provider answered 400: bad model",
    });
  });

  it(`reads at most ${MAX_ERROR_BODY_BYTES} bytes of an error body, then stops the download`, async () => {
    const chunk = "x".repeat(1024);
    const { body, counted } = countedBody(chunk, 100_000);
    const options = answering(() => new Response(body, { status: 500 }));
    await expect(post(options, {}, {}, signal)).rejects.toMatchObject({
      status: 500,
      message: "The provider answered 500.",
    });
    expect(counted.cancelled).toBe(true);
    // The reader stops one chunk past the limit; the stream may have queued one more.
    expect(counted.pulled).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES / chunk.length + 2);
  });

  it("keeps the status line for a long JSON error body, whatever its message says", async () => {
    const message = "m".repeat(MAX_ERROR_BODY_BYTES);
    const options = answering(() => Response.json({ error: { message } }, { status: 502 }));
    await expect(post(options, {}, {}, signal)).rejects.toMatchObject({
      message: "The provider answered 502.",
    });
  });
});
