// The live agent view's session updates, shaped like the Agent Client
// Protocol's (plan, thought and message chunks, tool calls and their
// updates, permission requests, and the stop reason), plus Commons' own
// memory actions. They live in shared/ because the worker's built-in
// assistant (LLD-09) sends them and the page renders them.

/** A plan step, as ACP's plan entries. */
export type PlanEntry = {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
};

/** A tool call's kind, as ACP's tool kinds. */
export type ToolKind = "read" | "edit" | "search" | "execute" | "fetch" | "think" | "other";

/** What a tool call shows inline. */
export type ToolContent =
  | { type: "diff"; path: string; oldText: string; newText: string }
  | { type: "terminal"; command: string; output: string }
  | { type: "text"; text: string };

/** A tool call. */
export type ToolCall = {
  id: string;
  title: string;
  kind: ToolKind;
  status: "pending" | "in_progress" | "completed" | "failed";
  locations: { path: string; line?: number }[];
  content: ToolContent[];
  /** Why it never ran: a project rule or the person refused it, or it was withdrawn. */
  refused?: "rule" | "person" | "withdrawn";
  /** What the rule that refused it says, shown on the row. */
  note?: string;
  /** For a `check` call (LLD-14): how many current decisions it read, and the first flagged one. */
  check?: { decisions: number; flagged: number; decision: string | null };
};

/** A call to one of Commons' own tools, linked into the project. */
export type MemoryAction = {
  id: string;
  text: string;
  link: { kind: "decision" | "task" | "fact"; title: string } | null;
  /** What the action did, so the share digest can be checked against the rows. */
  effect: "claimed" | "released" | "handedOff" | "learned" | "decided" | "finished" | "other";
};

/** An ACP permission option. */
export type PermissionOption = {
  id: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
};

/** A question the agent asks before acting. */
export type PermissionRequest = {
  id: string;
  title: string;
  detail: string;
  options: PermissionOption[];
  /** Every choice looks the same, with none the default: for a question, not a permission. */
  neutral?: true;
  /** The question at the end of a turn whether to share what the agent wrote. */
  share?: true;
  /** The request was cut short for the page: it can be refused here, but allowed only in the terminal. */
  truncated?: true;
};

/** What the agent offers to share when its turn ends. */
export type ShareDigest = { learned: number; decided: number; finished: number };

/**
 * Why a turn ended: ACP's stop reasons, plus "error" for a turn that failed
 * (the provider refused the request, or the network dropped).
 */
export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | "error";

/** One update in the stream. */
export type SessionUpdate =
  | { kind: "plan"; entries: PlanEntry[] }
  | { kind: "thought"; text: string }
  | { kind: "message"; text: string }
  | { kind: "tool_call"; call: ToolCall }
  | { kind: "tool_call_update"; id: string; patch: Partial<Omit<ToolCall, "id">> }
  | { kind: "memory"; action: MemoryAction }
  | { kind: "permission"; request: PermissionRequest }
  | { kind: "stop"; reason: StopReason; digest: ShareDigest; error?: string }
  /** A new turn: the person's prompt. Clears the last turn's thinking, message, and stop. */
  | { kind: "prompt"; text: string }
  /** A permission card was answered elsewhere, such as in the terminal; null if not by an option shown. */
  | { kind: "answered"; request: string; option: string | null; by?: "rule" }
  /** Something the session says that isn't a write to memory, such as a rule's refusal. */
  | { kind: "notice"; id: string; text: string }
  /** Takes a notice off the view, when what it says moved onto a row. */
  | { kind: "drop"; id: string }
  /** Which agent and project the session is, and whether its connection ended for good. */
  | { kind: "session"; agent: string; project: string; ended?: true }
  /** Starts the view over, before a snapshot of a session already running. */
  | { kind: "reset" };
