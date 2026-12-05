// A reader for server-sent events, the stream format both providers use.
// It yields each event's name and its data lines joined, as the HTML spec's
// event stream parsing does, and ignores comments and retry hints. As the
// spec says, an event the stream ends in the middle of is not dispatched:
// only a blank line ends an event.

/** One server-sent event. */
export type ServerEvent = { event: string | null; data: string };

/** The longest event, in characters, the reader keeps, so a broken stream can't fill memory. */
export const MAX_EVENT_LENGTH = 4 * 1024 * 1024;

/** Thrown when the stream breaks the format or an event is too long. */
export class StreamFormatError extends Error {
  override readonly name = "StreamFormatError";
}

/** Reads `body` as server-sent events. Stopping early cancels the body. */
export async function* readServerEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ServerEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | null = null;
  let data: string[] = [];
  let size = 0;
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const end = buffer.search(/\r\n|\r|\n/);
        // A "\r" at the end may be the first half of "\r\n": wait for the next chunk.
        if (end === -1 || (end === buffer.length - 1 && buffer.endsWith("\r"))) {
          break;
        }
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.startsWith("\r\n", end) ? 2 : 1));
        if (line === "") {
          if (data.length > 0) {
            yield { event, data: data.join("\n") };
          }
          event = null;
          data = [];
          size = 0;
          continue;
        }
        if (line.startsWith(":")) {
          continue;
        }
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let text = colon === -1 ? "" : line.slice(colon + 1);
        if (text.startsWith(" ")) {
          text = text.slice(1);
        }
        size += text.length;
        if (size > MAX_EVENT_LENGTH) {
          throw new StreamFormatError("An event in the stream is too long.");
        }
        if (field === "event") {
          event = text;
        } else if (field === "data") {
          data.push(text);
        }
      }
      if (buffer.length > MAX_EVENT_LENGTH) {
        throw new StreamFormatError("A line in the stream is too long.");
      }
    }
  } finally {
    if (!finished) {
      // The caller stopped early (an error event, a cancel): stop the download too.
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
