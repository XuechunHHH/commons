// `@commons/core/sources/github`: the GitHub connector (LLD-10), shared by
// the web worker and the daemon. `importGitHub` reads one repo from
// https://api.github.com through the `fetch` it is given, and writes each
// new version through the caller's sink. The mappers are pure, so the
// tests run them on fixtures.

export {
  checkGitHubToken,
  checkGitHubWriteToken,
  type Fetch,
  FINE_GRAINED_TOKEN_PREFIX,
  GITHUB_API_ORIGIN,
  GITHUB_API_VERSION,
  type GitHubErrorCode,
  GitHubImportError,
  MAX_GITHUB_TOKEN_LENGTH,
  MAX_RATE_LIMIT_RETRIES,
  MAX_RATE_LIMIT_WAIT_MS,
  MAX_RESPONSE_BYTES,
  type Sleep,
} from "./client.js";
export {
  type GitHubCursor,
  type GitHubCursorStore,
  type GitHubImportOptions,
  type GitHubImportPhase,
  type GitHubImportProgress,
  type GitHubImportResult,
  type GitHubImportStop,
  importGitHub,
  MAX_REPO_PROJECTS,
  type SourceSink,
} from "./import.js";
export {
  type GitHubProjectRef,
  type GitHubRepo,
  type ImportPlace,
  isRepoDoc,
  parseGitHubProjectUrl,
  parseGitHubRepo,
  repoFullName,
} from "./map.js";
export { sendGitHubUpdate } from "./send.js";
