// @commons/core/work: work items and current-state summaries, templates and
// their permission rules, the all-projects page, and markdown import and
// export (LLD-08).

export {
  exportProject,
  exportWorkItem,
  MarkdownExportError,
  type MarkdownFile,
} from "./markdown/export.js";
export {
  FILE_ID_LENGTH,
  isDecisionsHeading,
  isTasksHeading,
  MAX_MARKDOWN_LENGTH,
  normalizeText,
} from "./markdown/format.js";
export { importWorkItem, type MarkdownImport, type MarkdownSource } from "./markdown/import.js";
export {
  MarkdownImportError,
  type MarkdownIssue,
  type ParsedDecision,
  type ParsedSection,
  type ParsedTask,
  type ParsedWorkItem,
  parseWorkItem,
} from "./markdown/parse.js";
export {
  allProjects,
  itemsOf,
  OVERVIEW_KINDS,
  type Overview,
  type OverviewItem,
  type OverviewProject,
  WEEK_MS,
} from "./overview/overview.js";
export {
  BUILT_IN_TEMPLATES,
  chosenTemplate,
  FEATURE_WORK_TEMPLATE,
  RESEARCH_TEMPLATE,
  SIMPLE_TEMPLATE,
  templateChoice,
} from "./templates/builtin.js";
export { TEMPLATE_LINK_PARAM, templateFromLink, templateLink } from "./templates/link.js";
export {
  DEFAULT_PERMISSION_BUDGET_MS,
  type DecideOptions,
  decidePermission,
  type FailClosedReason,
  MAX_REQUEST_PATH_LENGTH,
  MAX_REQUEST_PATHS,
  MAX_REQUEST_TEXT_LENGTH,
  type PermissionDecision,
  type PermissionRequest,
  pathMatches,
} from "./templates/permission.js";
export {
  DECISIONS_SECTION,
  MAX_HEADING_LENGTH,
  MAX_MATCH_VALUE_LENGTH,
  MAX_MATCH_VALUES,
  MAX_RULE_TEXT_LENGTH,
  MAX_RULES,
  MAX_SECTIONS,
  MAX_TEMPLATE_LENGTH,
  type PermissionRule,
  parseTemplate,
  parseTemplateJson,
  RULE_KINDS,
  type Rule,
  type RuleMatch,
  rulesText,
  TASKS_SECTION,
  type Template,
  TemplateError,
  TOOL_KINDS,
  type ToolKind,
  templateJson,
} from "./templates/template.js";
export {
  type CloseIssue,
  CloseWorkItemError,
  closeWorkItem,
  openTasks,
} from "./workitems/close.js";
export { type Drafted, draftEvent, type EventAuthor } from "./workitems/draft.js";
export {
  buildSummary,
  replacements,
  type StaleReason,
  SUMMARY_KINDS,
  type Summary,
  type SummaryKind,
  summaryStaleness,
} from "./workitems/summary.js";
export { isoDate, oneLine } from "./workitems/text.js";
export {
  canSee,
  decisionsOf,
  findWorkItem,
  memberName,
  type ProjectView,
  readProjectView,
  sectionKey,
  sectionOf,
  sectionsOf,
  tasksOf,
} from "./workitems/view.js";
