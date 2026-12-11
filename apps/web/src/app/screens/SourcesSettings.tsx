// Settings, Sources (LLD-10): connect a GitHub repo to this project, with an
// optional read-only token, import it now, see how the last import went, and
// remove it. Imports only read GitHub. What they write reaches teammates;
// the connection and the token stay in this browser.

import { checkGitHubToken, checkGitHubWriteToken } from "@commons/core/sources/github";
import { type FormEvent, useState } from "react";
import type { SourceConnection, SourceImportSummary, SourceProgress } from "../../shared/protocol";
import { useApi, useClient, useNotices } from "../api";
import { count, formatDateTime, formatTime } from "../ui/format";
import { Button, Field, inputClass, Note, Skeleton } from "../ui/ui";
import styles from "./screens.module.css";

const PHASES: Record<SourceProgress["phase"], string> = {
  repo: "Reading the repo",
  milestones: "Reading milestones",
  projects: "Reading Projects boards",
  issues: "Reading issues and pull requests",
  docs: "Reading docs",
};

function progressText(progress: SourceProgress): string {
  const done = `${count(progress.written, "item")} new, ${progress.unchanged.toLocaleString("en-US")} unchanged`;
  return progress.waitingUntil === null
    ? `${PHASES[progress.phase]}: ${done}.`
    : `Waiting for GitHub's rate limit until ${formatTime(progress.waitingUntil)}: ${done}.`;
}

function summaryText(summary: SourceImportSummary): string {
  const kinds = summary.writtenByType;
  const parts = [
    count(kinds.issue, "issue"),
    count(kinds.pull, "pull request"),
    count(kinds.milestone, "milestone"),
    count(kinds.doc, "doc"),
    count(kinds["project-item"], "board item"),
  ];
  const lines = [
    `Last import ${formatDateTime(summary.at)}: ${count(summary.written, "new version")} (${parts.join(", ")}), ${summary.unchanged.toLocaleString("en-US")} unchanged.`,
  ];
  if (summary.removedSecrets > 0) {
    lines.push(`Removed ${count(summary.removedSecrets, "secret")} before writing.`);
  }
  return lines.join(" ");
}

function SourceRow({
  project,
  source,
  progress,
  onChanged,
}: {
  project: string;
  source: SourceConnection;
  progress: SourceProgress | undefined;
  onChanged: () => void;
}) {
  const client = useClient();
  const [message, setMessage] = useState<string | null>(null);
  const running = source.running || progress !== undefined;
  const last = source.lastImport;
  return (
    <li className={styles.form}>
      <div className={styles.row}>
        <a href={source.url} target="_blank" rel="noreferrer noopener">
          {source.repo}
        </a>
        <span className={styles.muted}>
          {source.hasToken ? "With a token" : "Public, no token"}
        </span>
      </div>
      <p className={styles.muted} role="status" aria-live="polite">
        {progress !== undefined
          ? progressText(progress)
          : last === null
            ? "Not imported yet."
            : summaryText(last)}
      </p>
      {!running && last?.stopped ? (
        <Note tone="error" title="The last import stopped early">
          {last.stopped.message}
        </Note>
      ) : null}
      {!running && last !== null && last.notes.length > 0 ? (
        <ul className={styles.list}>
          {last.notes.map((note) => (
            <li key={note} className={styles.muted}>
              {note}
            </li>
          ))}
        </ul>
      ) : null}
      <div className={styles.formRow}>
        {running ? (
          <Button
            onClick={async () => {
              await client.call("cancelSourceImport", { project, repo: source.repo });
            }}
          >
            Cancel
          </Button>
        ) : (
          <Button
            onClick={async () => {
              setMessage(null);
              try {
                await client.call("importGitHub", { project, repoUrl: source.repo, token: null });
              } catch (error) {
                setMessage(error instanceof Error ? error.message : String(error));
              }
              onChanged();
            }}
          >
            Import now
          </Button>
        )}
        <Button
          variant="quiet"
          onClick={async () => {
            try {
              await client.call("removeSource", { project, repo: source.repo });
              setMessage(null);
            } catch (error) {
              setMessage(error instanceof Error ? error.message : String(error));
            }
            onChanged();
          }}
        >
          Remove
        </Button>
      </div>
      {message === null ? null : <p className={styles.muted}>{message}</p>}
    </li>
  );
}

/**
 * The optional GitHub write token (LLD-12), which sends approved updates
 * from this browser. It is stored apart from the read tokens.
 */
function WriteToken({ project }: { project: string }) {
  const client = useClient();
  const saved = useApi("githubWriteToken", { project });
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (next: string | null) => {
    setError(null);
    if (next !== null) {
      try {
        checkGitHubWriteToken(next.trim());
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
    }
    setBusy(true);
    try {
      const saving = client.call("saveGitHubWriteToken", { project, token: next });
      setToken("");
      await saving;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      saved.reload();
    }
  };
  const hasToken = saved.state === "ready" && saved.data.hasToken;
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void save(token);
      }}
    >
      <Field
        label="GitHub write token (optional)"
        hint="Sends updates you approve. Use a fine-grained token with Issues read and write. Add Pull requests read and write to comment on PRs. Classic and OAuth tokens are refused. Sent only to https://api.github.com."
        error={error}
      >
        {(props) => (
          <input
            {...props}
            className={inputClass}
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
      {hasToken ? <p className={styles.muted}>A write token is saved in this browser.</p> : null}
      <div className={styles.formRow}>
        <Button type="submit" disabled={busy || token.trim() === ""}>
          {hasToken ? "Replace write token" : "Save write token"}
        </Button>
        {hasToken ? (
          <Button variant="quiet" disabled={busy} onClick={() => save(null)}>
            Remove write token
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** The project's sources on this device, and a form to add a GitHub repo. */
export function SourcesSettings({ project }: { project: string }) {
  const client = useClient();
  const sources = useApi("sources", { project });
  const [repoUrl, setRepoUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  // A token the connector refuses shows under the token; anything else under the repo.
  const [repoError, setRepoError] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, SourceProgress>>({});
  useNotices((notice) => {
    if (notice.kind !== "source" || notice.project !== project) {
      return;
    }
    const key = notice.repo.toLowerCase();
    setProgress((current) => {
      const next = { ...current };
      if (notice.progress === null) {
        delete next[key];
      } else {
        next[key] = notice.progress;
      }
      return next;
    });
    // A repo just added shows up with its first progress; an ended import shows its summary.
    if (notice.progress === null || progress[key] === undefined) {
      sources.reload();
    }
  });
  const add = async (event: FormEvent) => {
    event.preventDefault();
    setRepoError(null);
    setTokenError(null);
    if (token !== "") {
      try {
        checkGitHubToken(token.trim());
      } catch (failure) {
        setTokenError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
    }
    setBusy(true);
    try {
      // The import's reply comes when it ends; its progress shows on the repo's row meanwhile.
      const adding = client.call("importGitHub", {
        project,
        repoUrl,
        token: token === "" ? null : token,
      });
      setToken("");
      await adding;
      setRepoUrl("");
    } catch (failure) {
      setRepoError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      sources.reload();
    }
  };
  return (
    <div className={styles.form}>
      <p className={styles.muted}>
        Import a GitHub repo's issues, pull requests, milestones, docs, and Projects boards into
        this project's memory, so teammates and their agents see them without a token. Imports only
        read GitHub. Imported items sync to teammates like any other change. The connection and its
        token stay in this browser.
      </p>
      <p className={styles.muted}>
        Folders connect from the commons command: <code>commons connect folder &lt;path&gt;</code>{" "}
        imports a local folder's markdown files. This browser can't read local folders.
      </p>
      {sources.state === "loading" ? (
        <Skeleton lines={2} label="Loading the sources" />
      ) : sources.state === "error" ? (
        <Note tone="error" title="The sources couldn't be read">
          {sources.error.message}
        </Note>
      ) : sources.data.length === 0 ? null : (
        <ul className={styles.list} aria-label="Connected sources">
          {sources.data.map((source) => (
            <SourceRow
              key={source.repo.toLowerCase()}
              project={project}
              source={source}
              progress={progress[source.repo.toLowerCase()]}
              onChanged={sources.reload}
            />
          ))}
        </ul>
      )}
      <form className={styles.form} onSubmit={add}>
        <Field label="GitHub repo" hint="Such as https://github.com/owner/repo." error={repoError}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={repoUrl}
              onChange={(event) => setRepoUrl(event.target.value)}
              placeholder="https://github.com/owner/repo"
              spellCheck={false}
              autoComplete="off"
              required
            />
          )}
        </Field>
        <Field
          label="Token (optional)"
          hint="Needed for a private repo and for Projects boards. Use a fine-grained token with read-only access to Metadata, Issues, Pull requests, Contents, and Projects; a classic token is refused. It is sent only to https://api.github.com."
          error={tokenError}
        >
          {(props) => (
            <input
              {...props}
              className={inputClass}
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <div>
          <Button type="submit" variant="primary" disabled={busy || repoUrl.trim() === ""}>
            {busy ? "Importing" : "Add and import"}
          </Button>
        </div>
      </form>
      <WriteToken project={project} />
    </div>
  );
}
