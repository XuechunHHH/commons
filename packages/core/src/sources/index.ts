// `@commons/core/sources`: what the connectors (LLD-10), the web app, and the
// daemon share about items imported from GitHub and Notion. The derived ID
// and the references agents cite, the secret scrub and dedupe a connector
// runs before it writes, the import budgets, and the board, milestone, and
// brief views across Commons tasks and source items (LLD-11). The event
// itself, `SourceItemSeen`, and its limits are in the main entry point. The
// import run every connector shares, and the Notion connector, are here too,
// with proposed updates (LLD-12): the checks, the automatic proposals, and
// the Notion sender.

export {
  briefSourceItems,
  RECALL_EXCERPT_LENGTH,
  type ResolvedCitations,
  recallSourceItems,
  resolveBasedOn,
  type SourceItemRow,
  sourceCitationProblem,
  sourceItemRow,
} from "./agent.js";
export {
  freshUsage,
  type ImportBudget,
  type ImportUsage,
  MAX_IMPORT_DOC_BYTES,
  MAX_IMPORT_DOCS,
  MAX_IMPORT_ITEMS,
  MAX_IMPORT_REQUESTS,
  MAX_PROJECT_EVENTS_FOR_IMPORT,
  reachedBudget,
} from "./budgets.js";
export {
  FOLDER_ITEM_TYPE,
  FOLDER_SYSTEM,
  type FolderFile,
  type FolderImportOptions,
  firstHeading,
  folderDocExternalId,
  folderDocItem,
  folderExternalId,
  folderItem,
  folderLinks,
  importFolder,
  isFolderDoc,
  isFolderLabel,
  isFolderPath,
  isSkippedFolder,
  labelFromName,
  MAX_FOLDER_LABEL_LENGTH,
  SKIPPED_FOLDER_NAMES,
} from "./folder.js";
export {
  formatSourceRef,
  parseSourceRef,
  type SourceRef,
  sourceEntityId,
} from "./ids.js";
export {
  type ImportReport,
  type ImportSink,
  type ImportStop,
  ImportStoppedError,
  SourceImport,
} from "./importer.js";
export {
  cutText,
  FIELD_LIST_SEPARATOR,
  fieldList,
  needsWrite,
  type ProjectedSourceItem,
  SOURCE_FIELDS,
  SOURCE_SYSTEM_NAMES,
  SOURCE_TYPE_NAMES,
  type SourceItemBody,
  scrubSourceItem,
  sourceContentHash,
  sourceItemText,
} from "./item.js";
export {
  importNotion,
  MAX_NOTION_RETRIES,
  MAX_NOTION_RETRY_WAIT_MS,
  NOTION_API_ORIGIN,
  NOTION_API_VERSION,
  NOTION_CURSOR_LOOKBACK_MS,
  NotionError,
  type NotionImportResult,
  type NotionOptions,
  notionBlocksText,
  notionDatabaseItem,
  notionIdFromUrl,
  notionItemUrl,
  notionPageItem,
  notionRowItem,
} from "./notion.js";
export {
  isSampleGitHubOwner,
  isSampleNotionId,
  SAMPLE_GITHUB_OWNER,
  SAMPLE_ITEM_REFUSAL,
  SAMPLE_NOTION_IDS,
} from "./sample.js";
export {
  checkNotionWriteToken,
  MAX_MARKER_PAGES,
  type PlannedSend,
  planSend,
  sendNotionUpdate,
  stateIsStale,
  UpdateNotApprovedError,
  type UpdateSendOptions,
  type UpdateSendResult,
  UpdateTokenError,
} from "./send.js";
export {
  automaticUpdateProposal,
  describeUpdateChange,
  githubProposalMarker,
  linkedSourceItem,
  MAX_COMMENT_CHOICE_LENGTH,
  MAX_COMMENT_DECISIONS,
  MAX_OPEN_UPDATE_PROPOSALS,
  MAX_UPDATE_REASON_LENGTH,
  MAX_UPDATE_SENDS_PER_MINUTE,
  NOTION_STATUS_NAMES,
  NOTION_STATUS_PROPERTY,
  notionProposalMarker,
  openUpdateProposals,
  type PreparedProposal,
  prepareUpdateProposal,
  quoteSafely,
  scrubUpdateComment,
  UPDATE_TARGET_TYPES,
  type UpdateProposalBody,
  type UpdateProposalInput,
  type UpdateProposalRow,
  updateChangeKey,
  updateProposalRows,
} from "./updates.js";
export {
  BOARD_COLUMNS,
  BOARD_SOURCE_TYPES,
  type BoardCard,
  type BoardColumn,
  boardCards,
  type CurrentSourceItem,
  currentSourceItems,
  type LinkedCardItem,
  type MilestoneView,
  milestones,
  ORIGINS,
  type Origin,
  SOURCE_BOARD_COLUMNS,
  TASK_BOARD_COLUMNS,
} from "./views.js";
