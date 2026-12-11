// A scripted agent for the video's before-and-after: the same steps twice,
// with no model and no tokens. It is labeled on screen as "A scripted agent,
// the same steps twice".
//
//   Run A, without Commons:  node video/scripted-agent.mjs --note <file>
//     reads the decision from a plain note, as a memory file would hold it,
//     and goes on to build.
//   Run B, with Commons:     commons run scripted --adapter "node video/scripted-agent.mjs"
//     is an ACP adapter. Before building, it calls the project's MCP tool
//     `check` (SCRIPTED_AGENT_TOOL changes the name) and prints what the tool
//     returned, word for word. When the tool flags the decision, it stops.
//
// Both runs work on TASK. Every line about the decision or its source comes
// from the note or from the tool, never from this file.

import { existsSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TASK } from "./task.mjs";

const TOOL = process.env.SCRIPTED_AGENT_TOOL ?? "check";

/** The text of an MCP tool result, as the agent would read it. */
function resultText(result) {
  return (result.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/** Whether a check result says something no longer holds. */
function flagged(text) {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed.flags) && parsed.flags.length > 0;
  } catch {
    return /changed|contradicted|no evidence|agent-only/i.test(text);
  }
}

/** The flags' reasons, as the tool wrote them, or the whole text. */
function reasons(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed.flags.map((flag) => flag.reason);
  } catch {
    return [text];
  }
}

const noteAt = process.argv.indexOf("--note");
if (noteAt !== -1) {
  // Run A: the plain note is all this agent knows.
  const note = readFileSync(process.argv[noteAt + 1], "utf8").trim();
  console.log(`Task: ${TASK}`);
  console.log("Reading my notes...");
  for (const line of note.split("\n")) console.log(`  ${line}`);
  console.log("The notes say what to build. Building the invoice PDF from them.");
  console.log("Done: the invoice PDF follows the decision in my notes.");
} else {
  let mcp;
  agent({ name: "scripted-agent" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: false, sse: false } },
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      const [server] = params.mcpServers;
      mcp = new Client({ name: "scripted-agent", version: "0.0.0" });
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
      return { sessionId: "scripted-session" };
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const say = (text) =>
        client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          // Each message is its own paragraph; chunks of one message would run together.
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `${text}\n\n` },
          },
        });
      const update = (update) =>
        client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
      // SCRIPTED_AGENT_GO, if set, names a file to wait for, so a recording can pair the live view first.
      const go = process.env.SCRIPTED_AGENT_GO;
      while (go !== undefined && !existsSync(go))
        await new Promise((resolve) => setTimeout(resolve, 200));
      await say("Before I build, I'll check with Commons that the decision still holds.");
      await update({
        sessionUpdate: "tool_call",
        toolCallId: "check-1",
        title: `mcp__commons__${TOOL}`,
        kind: "other",
        status: "in_progress",
      });
      const result = await mcp.callTool({ name: TOOL, arguments: {} });
      await update({
        sessionUpdate: "tool_call_update",
        toolCallId: "check-1",
        status: "completed",
      });
      const text = resultText(result);
      if (result.isError) {
        await say(`Commons could not run ${TOOL}: ${text} I'm not building until it can.`);
      } else if (flagged(text)) {
        await say(`Commons says: ${reasons(text).join(" ")}`);
        await say("So I won't build on it yet. A person should decide again first.");
      } else {
        await say("Commons says the decision holds. Building the invoice PDF.");
      }
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
}
