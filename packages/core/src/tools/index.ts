// `@commons/core/tools`: what every Commons agent tool implementation shares,
// the daemon's MCP server and the web app's built-in assistant alike. Their
// names, descriptions, and argument shapes, the row limits, the secret
// scanner, time arguments, and the sentence that describes an event.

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
export { describeEvent, isRename, nameOf } from "./describe.js";
export { findSecret, SECRET_PLACEHOLDER, scrubSecrets } from "./secrets.js";
export { parseTime, parseUntil, showDate, showTime, TimeArgumentError } from "./time.js";
