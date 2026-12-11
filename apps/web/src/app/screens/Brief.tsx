// The project brief: the decisions to check, what changed since the last
// visit, open disagreements, live claims, and the ask box.

import { useEffect, useState } from "react";
import type { Brief as BriefData, ChangeItem, DisagreementView } from "../../shared/protocol";
import { useApi, useClient, useNow } from "../api";
import { links } from "../router";
import { byline, count, formatDay, formatTime, formatWeekday } from "../ui/format";
import { Button, Empty, Note, Skeleton } from "../ui/ui";
import { AskBox } from "./Ask";
import { ChangeLines } from "./ChangeLines";
import { ToCheckCard } from "./Check";
import styles from "./screens.module.css";

/** Questions the ask box offers for the sample project. */
export const SAMPLE_QUESTIONS = [
  "Why did we switch to Stripe invoices?",
  "What blocks the refund flow?",
  "Who decided integer cents?",
];

/**
 * The changes the brief shows first: decisions, finished or blocked tasks,
 * claims, handoffs, and work items. Facts show up through the decisions and
 * tasks they belong to, and "Show all" lists them too.
 */
export function keyChanges(items: ChangeItem[]): ChangeItem[] {
  return items.filter(
    (item) =>
      item.kind !== "fact" &&
      !(item.kind === "task" && (item.status === "doing" || item.status === "todo")),
  );
}

function Disagreement({ item, project }: { item: DisagreementView; project: string }) {
  switch (item.kind) {
    case "contradiction":
      return (
        <li style={{ display: "grid", gap: 8 }}>
          <span className={styles.lineTitle}>Two facts disagree</span>
          <blockquote className={styles.quote}>
            {item.a.text}
            <span className={styles.muted} style={{ display: "block" }}>
              {byline(item.a.author, item.a.agent)} · {formatDay(item.a.at)}
            </span>
          </blockquote>
          <blockquote className={styles.quote}>
            {item.b.text}
            <span className={styles.muted} style={{ display: "block" }}>
              {byline(item.b.author, item.b.agent)} · {formatDay(item.b.at)}
            </span>
          </blockquote>
        </li>
      );
    case "supersession":
      return (
        <li style={{ display: "grid", gap: 4 }}>
          <span className={styles.lineTitle}>
            {count(item.by.length, "decision")} replace{" "}
            <a href={links.decision(project, item.decision.id)}>{item.decision.choice}</a>
          </span>
          <span className={styles.muted}>{item.by.map((d) => d.choice).join(" · ")}</span>
        </li>
      );
    case "claims":
      return (
        <li style={{ display: "grid", gap: 4 }}>
          <span className={styles.lineTitle}>Claimed twice: {item.task.title}</span>
          <span className={styles.muted}>
            {item.claims.map((claim) => byline(claim.member, claim.agent)).join(" and ")}
          </span>
        </li>
      );
  }
}

/** The brief's content. */
export function BriefView({ brief }: { brief: BriefData }) {
  const project = brief.project.id;
  const now = useNow();
  const [all, setAll] = useState(false);
  const key = keyChanges(brief.changes);
  const shown = all || key.length === 0 ? brief.changes : key;
  const sinceLabel = brief.firstVisit
    ? `Since ${formatWeekday(brief.since)}`
    : `Since your last visit, ${formatWeekday(brief.since)}`;
  return (
    <div className={styles.columns}>
      <div className={`${styles.stack} ${styles.column}`} style={{ gap: "var(--s-7)" }}>
        <ToCheckCard project={project} toCheck={brief.toCheck} now={now} />
        <AskBox project={project} suggestions={brief.project.sample ? SAMPLE_QUESTIONS : []} />
        <section className={styles.section} aria-labelledby="since-title">
          <div className={styles.sectionHead}>
            <h2 id="since-title">{sinceLabel}</h2>
            <span className={styles.sectionNote}>{count(shown.length, "change")}</span>
          </div>
          {brief.changes.length === 0 ? (
            <Empty title="Nothing has changed yet">
              Record a decision, or connect an agent, and changes show up here.
            </Empty>
          ) : (
            <>
              <ChangeLines items={shown} project={project} label="Changes" />
              {shown.length < brief.changes.length ? (
                <div>
                  <Button variant="quiet" onClick={() => setAll(true)}>
                    Show all {brief.changes.length} changes
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
      <aside className={styles.aside} aria-label="Needs you">
        <section className={styles.panel} aria-labelledby="needs-title">
          <h2 id="needs-title" style={{ fontSize: "var(--t-lg)" }}>
            Needs you
          </h2>
          {brief.disagreements.length === 0 ? (
            <p className={styles.muted}>No open disagreements.</p>
          ) : (
            <ul className={styles.list} style={{ gap: "var(--s-5)" }}>
              {brief.disagreements.map((item) => (
                <Disagreement
                  key={
                    item.kind === "contradiction"
                      ? item.a.id
                      : item.kind === "claims"
                        ? item.task.id
                        : item.decision.id
                  }
                  item={item}
                  project={project}
                />
              ))}
            </ul>
          )}
        </section>
        <section className={styles.section} aria-labelledby="claims-title">
          <h2 id="claims-title" style={{ fontSize: "var(--t-lg)" }}>
            Claimed now
          </h2>
          {brief.liveClaims.length === 0 ? (
            <p className={styles.muted}>
              No live claims. Agents claim a task while they work on it.
            </p>
          ) : (
            <ul className={styles.list}>
              {brief.liveClaims.map(({ claim, task }) => (
                <li key={claim.id} style={{ display: "grid", gap: 2 }}>
                  <span className={styles.lineTitle}>{task.title}</span>
                  <span className={styles.muted}>
                    {byline(claim.member, claim.agent)}, until {formatTime(claim.until)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className={styles.section} aria-labelledby="open-title">
          <h2 id="open-title" style={{ fontSize: "var(--t-lg)" }}>
            Open work
          </h2>
          <p className={styles.muted}>
            {count(brief.openWork.workItems, "work item")},{" "}
            {count(brief.openWork.tasks, "open task")}
            {brief.openWork.blocked > 0 ? `, ${brief.openWork.blocked} blocked` : ""}.{" "}
            <a href={links.tab(project, "work")}>See the work</a>
          </p>
        </section>
      </aside>
    </div>
  );
}

/** The brief screen. */
export function Brief({ project }: { project: string }) {
  const now = useNow();
  const client = useClient();
  const brief = useApi("brief", { project, now });
  const shown = brief.state === "ready";
  // Seeing the brief is the visit; the next one shows what changed since.
  useEffect(() => {
    if (shown) {
      client.call("visit", { project, now }).catch(() => undefined);
    }
  }, [client, project, now, shown]);
  if (brief.state === "loading") {
    return <Skeleton lines={6} label="Reading the brief" />;
  }
  if (brief.state === "error") {
    return (
      <Note tone="error" title="The brief couldn't be read">
        {brief.error.message}
      </Note>
    );
  }
  return <BriefView brief={brief.data} />;
}
