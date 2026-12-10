// `@commons/core/setup`: shared skills and MCP servers (LLD-13). What the
// daemon and the web app both use to share setup: the skill file format,
// the checks and the secret scrub, the proposed-skill fact, and the names
// agents see.

export {
  COMMONS_MCP_SERVER_NAME,
  describeTransport,
  type McpServerInput,
  mcpServerSharedBody,
  PROPOSED_SKILL_ENTITY_PREFIX,
  PROPOSED_SKILL_SOURCE,
  parseSkillFile,
  proposedSkillFact,
  readProposedSkill,
  SetupError,
  SKILL_PROMPT_PREFIX,
  SKILL_RESOURCE_PREFIX,
  SKILL_TRUST_NOTE,
  type SkillFile,
  skillFileText,
  skillSharedBody,
} from "./share.js";
