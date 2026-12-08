// The names people see for agents, by the agent id that events carry. The
// daemon's `commons agents` and the web app's agent names both read these.

/** Display names of the agents Commons knows, by agent id. */
export const AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  kiro: "Kiro",
  qwen: "Qwen Code",
  opencode: "OpenCode",
  goose: "Goose",
  copilot: "Copilot",
  kimi: "Kimi",
  vibe: "Vibe",
  junie: "Junie",
  auggie: "Auggie",
  openhands: "OpenHands",
  assistant: "Assistant",
};

/**
 * An agent's display name: known agents by brand, others as written. A
 * second session of one agent on a device is "kiro-2" (the daemon names it
 * so), shown as "Kiro 2".
 */
export function agentDisplayName(agent: string): string {
  const known = displayName(agent);
  if (known !== undefined) {
    return known;
  }
  const session = /^(.+)-(\d+)$/.exec(agent);
  const base = session === null ? undefined : displayName(session[1] as string);
  return base === undefined ? agent : `${base} ${session?.[2]}`;
}

// Own keys only, so an id like "constructor" or "__proto__" shows as written.
function displayName(agent: string): string | undefined {
  return Object.hasOwn(AGENT_DISPLAY_NAMES, agent) ? AGENT_DISPLAY_NAMES[agent] : undefined;
}
