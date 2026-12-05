// L1 tests of the server-sent events reader.

import { describe, expect, it } from "vitest";
import { MAX_EVENT_LENGTH, readServerEvents, StreamFormatError } from "./sse";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function all(chunks: string[]) {
  const events = [];
  for await (const event of readServerEvents(streamOf(chunks))) {
    events.push(event);
  }
  return events;
}

describe("readServerEvents", () => {
  it("joins events split across chunks, with any line ending", async () => {
    expect(
      await all([
        "event: a\r",
        '\ndata: {"x":',
        "1}\r\n\r",
        "\n: comment\ndata: one\ndata: two\n\n",
      ]),
    ).toEqual([
      { event: "a", data: '{"x":1}' },
      { event: null, data: "one\ntwo" },
    ]);
  });

  it("decodes characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("data: café\n\n");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 9));
        controller.enqueue(bytes.slice(9));
        controller.close();
      },
    });
    const events = [];
    for await (const event of readServerEvents(stream)) {
      events.push(event);
    }
    expect(events).toEqual([{ event: null, data: "café" }]);
  });

  it("drops an event the stream ends in the middle of, as the spec says", async () => {
    expect(await all(["data: one\n\n", "data: cut off"])).toEqual([{ event: null, data: "one" }]);
  });

  it("refuses an event too long to keep", async () => {
    await expect(all([`data: ${"x".repeat(MAX_EVENT_LENGTH + 1)}\n\n`])).rejects.toThrow(
      StreamFormatError,
    );
  });
});
