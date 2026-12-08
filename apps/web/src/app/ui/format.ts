// How the screens write times, people, and agents.

import type { TaskStatus } from "@commons/core";
import type { Person } from "../../shared/protocol";

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  kiro: "Kiro",
  assistant: "Assistant",
};

/**
 * An agent's display name: known agents by brand, others as written. A
 * second session of one agent on a device is "kiro-2" (the daemon names it
 * so), shown as "Kiro 2".
 */
export function agentName(agent: string): string {
  const known = AGENT_NAMES[agent];
  if (known !== undefined) {
    return known;
  }
  const session = /^(.+)-(\d+)$/.exec(agent);
  const base = session === null ? undefined : AGENT_NAMES[session[1] as string];
  return base === undefined ? agent : `${base} ${session?.[2]}`;
}

/** "Ana Ruiz", or "Ana Ruiz's Claude" when an agent wrote it. */
export function byline(person: Person, agent: string | null): string {
  if (person.me === true) {
    // "Your Claude", never "You's Claude" for someone who hasn't set a name.
    return agent === null ? person.name : `Your ${agentName(agent)}`;
  }
  return agent === null ? person.name : `${person.name}'s ${agentName(agent)}`;
}

/** Task statuses as the screens say them, typed against core's TaskStatus. */
export const STATUS_LABELS = {
  todo: "To do",
  doing: "Doing",
  blocked: "Blocked",
  done: "Done",
} as const satisfies Record<TaskStatus, string>;

/** "Dec 4". */
export function formatDay(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** "Thu, Dec 3". */
export function formatWeekday(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** "3 PM" or "3:40 PM". */
export function formatTime(ms: number): string {
  const date = new Date(ms);
  return date.toLocaleTimeString("en-US", {
    hour: "numeric",
    ...(date.getMinutes() === 0 ? {} : { minute: "2-digit" }),
  });
}

/** "Dec 4, 3:40 PM". */
export function formatDateTime(ms: number): string {
  return `${formatDay(ms)}, ${formatTime(ms)}`;
}

/** "just now", "5 min ago", "3 h ago", or the date. */
export function formatAgo(ms: number, now: number): string {
  const minutes = Math.round((now - ms) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} h ago`;
  }
  return formatDay(ms);
}

/** "1 thing" or "3 things". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
