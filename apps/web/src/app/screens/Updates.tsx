// The Updates tab (LLD-12): every change Commons or an agent proposes to a
// GitHub issue or PR, or a Notion row. A person reads the exact change, the
// full comment, and the item's link, then approves or dismisses it. An
// approved GitHub update is sent from this browser with its write token. A
// Notion update waits for a computer with the Notion connector.
//
// Imported and proposed text is shown as text only, never as markup, and
// only the item's own https link and a github.com comment link are links.

import { OPEN_UPDATE_PROPOSAL_STATES as OPEN_STATES } from "@commons/core";
import { useId, useState } from "react";
import type { Person, UpdateRowView, UpdateSendView } from "../../shared/protocol";
import { useApi, useClient } from "../api";
import { links } from "../router";
import { byline, formatDay } from "../ui/format";
import { SourceMark } from "../ui/SourceMark";
import { Button, Empty, isSafeLink, Note, Skeleton, Tag } from "../ui/ui";
import screens from "./screens.module.css";
import styles from "./updates.module.css";

const STATE_LABELS: Record<UpdateRowView["state"], string> = {
  proposed: "Proposed",
  approved: "Approved",
  dismissed: "Dismissed",
  sent: "Sent",
  stale: "Stale",
  failed: "Failed",
};

/** A person as a sentence names them: "you" for this device's member. */
function who(person: Person): string {
  return person.me === true ? "you" : person.name;
}

/** The words the row ends with once a send is done or a person dismissed it. */
function outcomeText(row: UpdateRowView): string | null {
  switch (row.state) {
    case "dismissed":
      return row.decidedBy === null ? "Dismissed." : `Dismissed by ${who(row.decidedBy)}.`;
    case "sent":
      return `Sent to ${row.systemName}.`;
    case "stale":
      return `${row.detail ?? "The item changed since the proposal."} Propose it again.`;
    case "failed":
      return row.detail ?? `${row.systemName} refused the change.`;
    default:
      return null;
  }
}

// Only a retry needs words: anything else shows as the row's new state.
function sendText(result: UpdateSendView): string | null {
  return result.outcome === "retry" ? result.detail : null;
}

function Row({
  project,
  row,
  writeToken,
  onChanged,
}: {
  project: string;
  row: UpdateRowView;
  writeToken: boolean;
  onChanged: () => void;
}) {
  const client = useClient();
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await work());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const decide = (decision: "approved" | "dismissed") =>
    run(async () => {
      await client.call("decideUpdate", { project, proposal: row.id, decision });
      return null;
    });
  const send = () =>
    run(async () => sendText(await client.call("sendUpdate", { project, proposal: row.id })));
  const final = !OPEN_STATES.includes(row.state);
  const outcome = outcomeText(row);
  const by = row.agent === null ? who(row.proposedBy) : byline(row.proposedBy, row.agent);
  return (
    <li>
      <article className={styles.row} aria-labelledby={titleId} data-final={final ? "" : undefined}>
        <div className={styles.head}>
          {row.type === null ? (
            <span className={styles.meta}>{row.systemName}</span>
          ) : (
            <SourceMark origin={row.system} type={row.type} number={row.number} />
          )}
          {/* The repo the send goes to, which the title and link can't prove. */}
          <span className={styles.ref}>{row.system === "github" ? row.ref : null}</span>
          <Tag tone={row.state === "proposed" ? "accent" : "neutral"}>
            {STATE_LABELS[row.state]}
          </Tag>
        </div>
        <h3 id={titleId} className={styles.title}>
          {row.url !== null && isSafeLink(row.url) ? (
            <a href={row.url} target="_blank" rel="noopener noreferrer">
              {row.title}
              <span className="visually-hidden"> (opens in a new tab)</span>
            </a>
          ) : (
            row.title
          )}
        </h3>
        {row.changes.length > 0 ? (
          <ul className={styles.changes} aria-label="Changes">
            {/* A proposal holds at most one state or status change, so each line is unique. */}
            {row.changes.map((change) => (
              <li key={change} className={styles.change}>
                {change}
              </li>
            ))}
          </ul>
        ) : null}
        {row.comment === null ? null : (
          <div>
            <span className={styles.label}>Comment</span>
            <p className={styles.comment}>{row.comment}</p>
          </div>
        )}
        <p className={styles.meta}>
          {row.reason.replace(/[.!?]$/, "")}. Proposed by {by}, {formatDay(row.at)}.
        </p>
        {row.state === "proposed" ? (
          <div className={styles.actions}>
            <Button disabled={busy} onClick={() => decide("approved")}>
              Approve
            </Button>
            <Button variant="quiet" disabled={busy} onClick={() => decide("dismissed")}>
              Dismiss
            </Button>
          </div>
        ) : row.state === "approved" ? (
          <div className={styles.actions}>
            {row.system !== "github" ? (
              <span className={styles.outcome}>
                Waiting for a computer with the Notion connector.
              </span>
            ) : writeToken ? (
              <Button variant="primary" disabled={busy} onClick={send}>
                {busy ? "Sending" : "Send"}
              </Button>
            ) : (
              <span className={styles.outcome}>
                Needs a write token.{" "}
                <a href={links.tab(project, "settings")}>Add one in Settings</a>.
              </span>
            )}
            {row.decidedBy === null ? null : (
              <span className={styles.meta}>Approved by {who(row.decidedBy)}.</span>
            )}
          </div>
        ) : (
          <p className={styles.outcome}>
            {outcome}
            {row.commentUrl === null ? null : (
              <>
                {" "}
                <a href={row.commentUrl} target="_blank" rel="noopener noreferrer">
                  See the comment
                  <span className="visually-hidden"> (opens in a new tab)</span>
                </a>
              </>
            )}
          </p>
        )}
        {message === null ? null : (
          <p className={styles.outcome} role="status">
            {message}
          </p>
        )}
      </article>
    </li>
  );
}

/** The Updates tab. */
export function Updates({ project }: { project: string }) {
  const view = useApi("updates", { project });
  if (view.state === "loading") {
    return <Skeleton lines={6} label="Loading the proposed updates" />;
  }
  if (view.state === "error") {
    return (
      <Note tone="error" title="The proposed updates couldn't be read">
        {view.error.message}
      </Note>
    );
  }
  const { rows, githubWriteToken } = view.data;
  if (rows.length === 0) {
    return (
      <Empty title="No proposed updates">
        Changes to GitHub and Notion wait here. A person approves each one.
      </Empty>
    );
  }
  const open = rows.filter((row) => OPEN_STATES.includes(row.state));
  const done = rows.filter((row) => !OPEN_STATES.includes(row.state));
  const list = (shown: UpdateRowView[], label: string) => (
    <ul className={styles.rows} aria-label={label}>
      {shown.map((row) => (
        <Row
          key={row.id}
          project={project}
          row={row}
          writeToken={githubWriteToken}
          onChanged={view.reload}
        />
      ))}
    </ul>
  );
  return (
    <div className={`${screens.stack} ${styles.page}`}>
      <section className={screens.section} aria-labelledby="updates-open">
        <div className={screens.sectionHead}>
          <h2 id="updates-open">Waiting for you</h2>
          <span className={screens.sectionNote}>Nothing is sent until someone approves it.</span>
        </div>
        {open.length === 0 ? (
          <p className={screens.muted}>Nothing waits for approval.</p>
        ) : (
          list(open, "Open proposals")
        )}
      </section>
      {done.length === 0 ? null : (
        <section className={screens.section} aria-labelledby="updates-done">
          <h2 id="updates-done">Done</h2>
          {list(done, "Done proposals")}
        </section>
      )}
    </div>
  );
}
