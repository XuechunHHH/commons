// The shapes of the identifiers events carry.

/** A member id: 1 to 64 letters, digits, `_`, or `-`. LLD-05 derives it from the member's key. */
export const MEMBER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A project id has the same shape as a member id. */
export const PROJECT_ID_PATTERN = MEMBER_ID_PATTERN;

/** An agent name, such as `claude` or `codex`: the member id shape. */
export const AGENT_ID_PATTERN = MEMBER_ID_PATTERN;

/**
 * An event ID: the SHA-256 of the event's canonical JSON, as 64 lowercase hex
 * digits. A fact, decision, work item, task, claim, or handoff is identified
 * by the ID of the event that created it.
 */
export const EVENT_ID_PATTERN = /^[0-9a-f]{64}$/;

/** A template's ID, such as `feature-work`: 1 to 40 lowercase letters, digits, or `-`. */
export const TEMPLATE_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
