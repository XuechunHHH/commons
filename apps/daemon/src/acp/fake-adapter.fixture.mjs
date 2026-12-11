// A stand-in ACP adapter for the CLI test. It starts the MCP servers that
// session/new names, the way a real agent does. FAKE_ADAPTER_MODE picks the
// turn:
// - "decide" (the default): records a decision through the Commons tools,
//   asks permission to edit .env, and ends the turn.
// - "wait": says "turn started", then waits for session/cancel
//   and ends the turn as cancelled.
// - "hang": never answers initialize, so the session never starts.
// - "refuse": ends the turn with the stop reason "refusal".
// - "ask": asks permission to run a command no rule covers, says the
//   answer, and ends the turn.
// FAKE_ADAPTER_STORY=1 makes the "decide" turn read like a real one.
// FAKE_ADAPTER_PIDFILE, if set, gets this process's pid.
// FAKE_ADAPTER_STUBBORN_CHILD=1 starts a child that ignores SIGTERM, and
// writes its pid to "<pid file>.child".

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let mcp;
let cancelTurn;
const mode = process.env.FAKE_ADAPTER_MODE ?? "decide";
// FAKE_ADAPTER_STORY=1 adds a plan and a thought, and ends with a plain message.
const story = process.env.FAKE_ADAPTER_STORY === "1";
if (process.env.FAKE_ADAPTER_STUBBORN_CHILD === "1") {
  const stubborn = spawn("sh", ["-c", "trap '' TERM; sleep 300"], { stdio: "ignore" });
  writeFileSync(`${process.env.FAKE_ADAPTER_PIDFILE}.child`, String(stubborn.pid));
}
if (process.env.FAKE_ADAPTER_PIDFILE !== undefined) {
  writeFileSync(process.env.FAKE_ADAPTER_PIDFILE, String(process.pid));
}
// Which source token variables this process inherited, by name only.
if (process.env.FAKE_ADAPTER_ENVFILE !== undefined) {
  const names = ["NOTION_TOKEN"].filter((name) => process.env[name] !== undefined);
  writeFileSync(process.env.FAKE_ADAPTER_ENVFILE, JSON.stringify(names));
}
// The terminal's Ctrl-C must reach Commons only: this process ignores SIGINT,
// so the test fails if Commons does not cancel through session/cancel.
process.on("SIGINT", () => {
  if (process.env.FAKE_ADAPTER_PIDFILE !== undefined) {
    writeFileSync(`${process.env.FAKE_ADAPTER_PIDFILE}.sigint`, "got SIGINT");
  }
});

agent({ name: "fake-adapter" })
  .onRequest(methods.agent.initialize, () =>
    mode === "hang"
      ? new Promise(() => undefined)
      : { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false, sse: false } } },
  )
  .onRequest(methods.agent.session.new, async ({ params }) => {
    const [server] = params.mcpServers;
    mcp = new Client({ name: "fake-adapter", version: "0.0.0" });
    await mcp.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        env: {
          ...process.env,
          ...Object.fromEntries(server.env.map((item) => [item.name, item.value])),
        },
        stderr: "inherit",
      }),
    );
    return { sessionId: "fake-session" };
  })
  .onNotification(methods.agent.session.cancel, () => cancelTurn?.())
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const send = (update) =>
      client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
    if (mode === "wait") {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "turn started" },
      });
      await new Promise((resolve) => {
        cancelTurn = resolve;
      });
      return { stopReason: "cancelled" };
    }
    if (mode === "refuse") {
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I can't help with that." },
      });
      return { stopReason: "refusal" };
    }
    if (mode === "ask") {
      await send({
        sessionUpdate: "tool_call",
        toolCallId: "ls-1",
        title: "Run ls",
        kind: "execute",
        status: "pending",
      });
      const asked = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "ls-1" },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "reject", name: "Reject once", kind: "reject_once" },
        ],
      });
      await send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `permission ${asked.outcome.outcome}` },
      });
      return { stopReason: "end_turn" };
    }
    if (story) {
      // A turn that reads like a real one, for the web app's screenshots.
      await send({
        sessionUpdate: "plan",
        entries: [
          { content: "Compare invoice vendors", priority: "high", status: "completed" },
          { content: "Record the decision", priority: "high", status: "in_progress" },
          { content: "Set the Stripe key in .env", priority: "medium", status: "pending" },
        ],
      });
      await send({
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: "Stripe already groups line items and attaches a PDF, so building our own renderer would take longer.",
        },
      });
    }
    await send({
      sessionUpdate: "tool_call",
      toolCallId: "decide-1",
      name: "mcp__commons__decide",
      title: "mcp__commons__decide",
      kind: "other",
      status: "in_progress",
    });
    const result = await mcp.callTool({
      name: "decide",
      arguments: { choice: "Use Stripe invoices", reason: "PDF rendering took 4 days" },
    });
    await send({ sessionUpdate: "tool_call_update", toolCallId: "decide-1", status: "completed" });
    if (story) {
      await send({
        sessionUpdate: "plan",
        entries: [
          { content: "Compare invoice vendors", priority: "high", status: "completed" },
          { content: "Record the decision", priority: "high", status: "completed" },
          { content: "Set the Stripe key in .env", priority: "medium", status: "in_progress" },
        ],
      });
    }
    await send({
      sessionUpdate: "tool_call",
      toolCallId: "env-1",
      title: "Edit .env",
      kind: "edit",
      status: "pending",
      locations: [{ path: "/repo/.env" }],
    });
    const permission = await client.request(methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "env-1" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "reject", name: "Reject once", kind: "reject_once" },
      ],
    });
    await send({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: story
          ? "I recorded the decision to use Stripe invoices. The project's rules kept me out of .env, so add the Stripe key there yourself."
          : `decide said ${result.isError ? "error" : "ok"}; permission ${permission.outcome.optionId}`,
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
