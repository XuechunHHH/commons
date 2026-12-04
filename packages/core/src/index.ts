// The public surface of @commons/core: events, the clock, and the Projector
// that builds a project's graph from its events.

export { CanonicalJsonError, canonicalJson, type JsonValue } from "./canonical.js";
export {
  ClockError,
  compareHlc,
  formatHlc,
  HLC_COUNTER_DIGITS,
  HLC_MAX_COUNTER,
  HLC_MS_DIGITS,
  HLC_PATTERN,
  type Hlc,
  HybridClock,
  MAX_CLOCK_DRIFT_MS,
  parseHlc,
} from "./clock.js";
export {
  compareEventOrder,
  EVENT_KINDS,
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventBody,
  type EventIssue,
  type EventKind,
  type EventOf,
  EventValidationError,
  eventId,
  eventIdText,
  eventSchema,
  INITIAL_TASK_STATUS,
  MAX_LIST_LENGTH,
  MAX_NAME_LENGTH,
  MAX_SIG_LENGTH,
  MAX_TEXT_LENGTH,
  parseEvent,
  SOURCE_KINDS,
  TASK_STATUSES,
} from "./events.js";
export { sha256Hex } from "./hash.js";
export {
  AGENT_ID_PATTERN,
  EVENT_ID_PATTERN,
  MEMBER_ID_PATTERN,
  PROJECT_ID_PATTERN,
} from "./ids.js";
export {
  type ApplyResult,
  type ClaimOverlap,
  type Contradiction,
  EventIntegrityError,
  type Flags,
  LABELS,
  type LiveClaim,
  ProjectMismatchError,
  Projector,
  type SupersessionConflict,
} from "./projector.js";
export {
  type GraphParams,
  type GraphRow,
  type GraphRun,
  type GraphStore,
  GraphStoreError,
  type GraphValue,
  type RelateNodeConnection,
  type RelateWasmDatabase,
  relateNodeStore,
  relateWasmStore,
} from "./store.js";

// Keys, the encrypted envelope, invites, rotation, retraction, recovery (LLD-05).
export * from "./crypto/index.js";
