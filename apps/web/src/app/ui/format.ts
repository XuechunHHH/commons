// How the screens write times, people, and agents.

import type { TaskStatus } from "@commons/core";
import type { BoardColumn } from "@commons/core/sources";
import { agentDisplayName } from "@commons/core/tools";
import type { Person } from "../../shared/protocol";

/** An agent's display name: known agents by brand, a second session as "Kiro 2", others as written. */
export function agentName(agent: string): string {
  return agentDisplayName(agent);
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

/** The board's column headings (LLD-11). To do and Done read as the task statuses do. */
export const COLUMN_LABELS = {
  todo: STATUS_LABELS.todo,
  doing: "In progress",
  done: STATUS_LABELS.done,
  closed: "Closed",
} as const satisfies Record<BoardColumn, string>;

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
