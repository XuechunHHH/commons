// A fake model provider for the assistant's tests: an HTTP server on
// 127.0.0.1 that answers each request with the next scripted stream of
// server-sent events, in Anthropic's, OpenAI's, or the Chat Completions
// format, or with plain JSON (Ollama's model list), and records every request
// it gets (method, path, headers, and body). No real provider and
// no real key are ever used.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** The fake key every assistant test uses. Not a real key. */
export const FAKE_KEY = "sk-ant-fake-key-for-tests-0123456789";

/** The session id the assistant tests start. */
export const TEST_SESSION = "0b0c5a6e-4d0e-4a59-9a43-6b1f2c3d4e5f";

/** One request the fake provider received. */
export type RecordedRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
};

/** What the fake provider answers one request with. */
export type ScriptedReply =
  | { events: { event?: string; data: unknown }[] }
  | { status: number; json: unknown }
  /** Sends nothing until the request is aborted. */
  | { hang: true };

/** A running fake provider. */
export type FakeProvider = {
  origin: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
};

/** Starts a fake provider on 127.0.0.1 that answers with `script`, in order. */
export async function startFakeProvider(script: ScriptedReply[]): Promise<FakeProvider> {
  const requests: RecordedRequest[] = [];
  let next = 0;
  const server: Server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    request.on("end", () => {
      requests.push({
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
      });
      const reply = script[next++] ?? {
        status: 500,
        json: { error: { message: "No more script." } },
      };
      if ("hang" in reply) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.flushHeaders();
        return;
      }
      if ("status" in reply) {
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.json));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      // Split every event across two writes, so the reader must join chunks.
      for (const item of reply.events) {
        // The Chat Completions stream ends with a bare `[DONE]`, not a JSON string.
        const data = item.data === "[DONE]" ? "[DONE]" : JSON.stringify(item.data);
        const frame = `${item.event === undefined ? "" : `event: ${item.event}\n`}data: ${data}\n\n`;
        const half = Math.floor(frame.length / 2);
        response.write(frame.slice(0, half));
        response.write(frame.slice(half));
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Anthropic stream events for one response. */
export const anthropic = {
  /** A response with an optional thought, optional text, and tool calls. */
  reply(options: {
    thought?: string;
    text?: string;
    tools?: { id: string; name: string; input: unknown }[];
    stop?: string;
    /** Ends the stream before `message_delta` and `message_stop`, as a dropped connection does. */
    cut?: boolean;
  }): ScriptedReply {
    const events: { event?: string; data: unknown }[] = [
      { event: "message_start", data: { type: "message_start", message: { id: "msg_1" } } },
    ];
    let index = 0;
    if (options.thought !== undefined) {
      events.push(
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index,
            content_block: { type: "thinking", thinking: "", signature: "" },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index,
            delta: { type: "thinking_delta", thinking: options.thought },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index,
            delta: { type: "signature_delta", signature: "sig-abc" },
          },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index } },
      );
      index++;
    }
    if (options.text !== undefined) {
      events.push(
        {
          event: "content_block_start",
          data: { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: options.text },
          },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index } },
      );
      index++;
    }
    for (const tool of options.tools ?? []) {
      const json = JSON.stringify(tool.input);
      const cut = Math.floor(json.length / 2);
      events.push(
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: json.slice(0, cut) },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json: json.slice(cut) },
          },
        },
        { event: "content_block_stop", data: { type: "content_block_stop", index } },
      );
      index++;
    }
    const stop = options.stop ?? ((options.tools ?? []).length > 0 ? "tool_use" : "end_turn");
    if (options.cut === true) {
      return { events };
    }
    events.push(
      { event: "ping", data: { type: "ping" } },
      {
        event: "message_delta",
        data: { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 9 } },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    );
    return { events };
  },
};

/** OpenAI Responses stream events for one response. */
export const openai = {
  reply(options: {
    thought?: string;
    text?: string;
    tools?: { id: string; name: string; input: unknown }[];
    /** Ends the stream before `response.completed`, as a dropped connection does. */
    cut?: boolean;
    /** Ends the response as incomplete, for this reason. */
    incomplete?: string;
  }): ScriptedReply {
    const output: Record<string, unknown>[] = [];
    const events: { event?: string; data: unknown }[] = [
      { event: "response.created", data: { type: "response.created", response: { id: "r" } } },
    ];
    if (options.thought !== undefined) {
      events.push({
        event: "response.reasoning_summary_text.delta",
        data: { type: "response.reasoning_summary_text.delta", delta: options.thought },
      });
      output.push({
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: options.thought }],
        encrypted_content: "enc-xyz",
      });
    }
    if (options.text !== undefined) {
      events.push({
        event: "response.output_text.delta",
        data: { type: "response.output_text.delta", delta: options.text },
      });
      output.push({
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text: options.text }],
      });
    }
    for (const tool of options.tools ?? []) {
      const item = {
        type: "function_call",
        id: `fc_${tool.id}`,
        call_id: tool.id,
        name: tool.name,
        arguments: JSON.stringify(tool.input),
      };
      events.push({
        event: "response.output_item.done",
        data: { type: "response.output_item.done", item },
      });
      output.push(item);
    }
    if (options.cut === true) {
      return { events };
    }
    events.push(
      options.incomplete === undefined
        ? {
            event: "response.completed",
            data: { type: "response.completed", response: { status: "completed", output } },
          }
        : {
            event: "response.incomplete",
            data: {
              type: "response.incomplete",
              response: {
                status: "incomplete",
                output,
                incomplete_details: { reason: options.incomplete },
              },
            },
          },
    );
    return { events };
  },
};

/** Chat Completions stream chunks for one response, as DeepSeek and Ollama send them. */
export const chat = {
  reply(options: {
    /** The field the thinking streams in: DeepSeek's `reasoning_content`, Ollama's `reasoning`. */
    // chat.ts's ReasoningField, written out: the browser tests' tsconfig reads this file without chat.ts.
    reasoningField?: "reasoning_content" | "reasoning";
    thought?: string;
    text?: string;
    tools?: { id: string; name: string; input: unknown }[];
    /** Streams each call's arguments in two chunks under its index, as DeepSeek does. */
    split?: boolean;
    finish?: string;
    /** Ends the stream before the finish reason, as a dropped connection does. */
    cut?: boolean;
  }): ScriptedReply {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
      data: { choices: [{ index: 0, delta, finish_reason: finish }] },
    });
    const events: { data: unknown }[] = [chunk({ role: "assistant", content: "" })];
    if (options.thought !== undefined) {
      events.push(chunk({ [options.reasoningField ?? "reasoning_content"]: options.thought }));
    }
    if (options.text !== undefined) {
      events.push(chunk({ content: options.text }));
    }
    (options.tools ?? []).forEach((tool, index) => {
      const json = JSON.stringify(tool.input);
      const call = { index, id: tool.id, type: "function" };
      if (options.split === true) {
        const cut = Math.floor(json.length / 2);
        events.push(
          chunk({
            tool_calls: [{ ...call, function: { name: tool.name, arguments: json.slice(0, cut) } }],
          }),
          chunk({ tool_calls: [{ index, function: { arguments: json.slice(cut) } }] }),
        );
      } else {
        events.push(
          chunk({ tool_calls: [{ ...call, function: { name: tool.name, arguments: json } }] }),
        );
      }
    });
    if (options.cut === true) {
      return { events };
    }
    const finish = options.finish ?? ((options.tools ?? []).length > 0 ? "tool_calls" : "stop");
    events.push(chunk({}, finish), { data: "[DONE]" });
    return { events };
  },
};

/** Ollama's answer to `POST /api/show` for a model with these capabilities. */
export function ollamaShow(capabilities: string[]): ScriptedReply {
  return { status: 200, json: { capabilities } };
}
