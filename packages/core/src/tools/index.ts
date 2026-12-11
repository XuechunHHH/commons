// `@commons/core/tools`: what every Commons agent tool implementation shares,
// the daemon's MCP server and the web app's built-in assistant alike. Their
// names, descriptions, and argument shapes, the row limits, the secret
// scanner, time arguments, the sentence that describes an event, and the
// Cypher reads behind `recall`, `why`, and `check`.

export { AGENT_DISPLAY_NAMES, agentDisplayName } from "./agents.js";
export {
  argumentName,
  DEFAULT_ROW_LIMIT,
  MAX_ROW_LIMIT,
  TOOL_ARGUMENTS,
  TOOL_DESCRIPTIONS,
  TOOL_NAMES,
  type ToolName,
} from "./arguments.js";
export {
  BRIEF_CHECK_FLAGS,
  type BriefToCheck,
  briefToCheck,
  CHECK_KINDS,
  CHECK_TAGS,
  type CheckFlag,
  type CheckInput,
  CheckInputError,
  type CheckKind,
  type CheckResult,
  check,
} from "./check.js";
export { describeEvent, isRename, nameOf, replacesText } from "./describe.js";
export {
  choiceWords,
  queryWords,
  type RecalledDecision,
  type RecalledFact,
  recallMatches,
} from "./recall.js";
export { findSecret, SECRET_PLACEHOLDER, scrubSecrets } from "./secrets.js";
export { parseTime, parseUntil, showDate, showTime, TimeArgumentError } from "./time.js";
export {
  type ChainHop,
  chainFromHead,
  headOf,
  MAX_CHAIN_HOPS,
  type WhyFact,
  type WhyItem,
  type WhyResult,
  why,
} from "./why.js";
