// A stand-in ACP adapter for the CLI test. It starts the MCP servers that
// session/new names, the way a real agent does, records a decision through
// the Commons tools on the first prompt, asks permission to edit .env, and
// ends the turn.

import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let mcp;

agent({ name: "fake-adapter" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: 1,
    agentCapabilities: { mcpCapabilities: { http: false, sse: false } },
  }))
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
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const send = (update) =>
      client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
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
    await send({
      sessionUpdate: "tool_call",
      toolCallId: "env-1",
      title: "Edit .env",
      kind: "edit",
      status: "pending",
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
        text: `decide said ${result.isError ? "error" : "ok"}; permission ${permission.outcome.optionId}`,
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
