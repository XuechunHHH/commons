// "What changed" as lines with a label column, as in the HLD's main screen.

import type { ReactNode } from "react";
import type { ChangeItem } from "../../shared/protocol";
import { links } from "../router";
import { byline, formatDateTime, formatDay, formatTime } from "../ui/format";
import { Tag } from "../ui/ui";
import styles from "./screens.module.css";

const STATUS_LABELS = {
  todo: "To do",
  doing: "Started",
  blocked: "Blocked",
  done: "Done",
} as const;

const SETUP_CHANGES = { shared: "Shared", updated: "Updated", removed: "Removed" } as const;

function Line({
  label,
  accent = false,
  strong = false,
  title,
  detail,
  who,
  at,
  plain = false,
}: {
  label: string;
  /** Decisions keep the accent color. */
  accent?: boolean;
  /** A blocked task: ink at weight 600, after a small dot. */
  strong?: boolean;
  title: ReactNode;
  detail?: ReactNode;
  who: string;
  at: number;
  plain?: boolean;
}) {
  return (
    <li className={styles.line}>
      <span
        className={`${styles.lineLabel} ${accent ? styles.lineLabelAccent : ""} ${strong ? styles.lineLabelStrong : ""}`}
      >
        {strong ? <span className={styles.lineDot} aria-hidden="true" /> : null}
        {label}
      </span>
      <span className={styles.lineBody}>
        <span className={plain ? styles.lineFact : styles.lineTitle}>{title}</span>
        {detail ? <span className={styles.lineDetail}>{detail}</span> : null}
      </span>
      <span className={styles.lineMeta}>
        {who} ·{" "}
        <time dateTime={new Date(at).toISOString()} title={formatDateTime(at)}>
          {formatDay(at)}
        </time>
      </span>
    </li>
  );
}

/** One change. */
export function ChangeLine({ item, project }: { item: ChangeItem; project: string }) {
  switch (item.kind) {
    case "decision":
      return (
        <Line
          label="Decision"
          accent
          title={<a href={links.decision(project, item.decision.id)}>{item.decision.choice}</a>}
          detail={
            <>
              {item.replaces.map((old) => (
                <span key={old.id} style={{ display: "block" }}>
                  Replaces <a href={links.decision(project, old.id)}>{old.choice}</a>
                </span>
              ))}
              <span style={{ display: "block" }}>Reason: {item.decision.reason}</span>
            </>
          }
          who={byline(item.decision.author, item.decision.agent)}
          at={item.at}
        />
      );
    case "fact":
      return (
        <Line
          label="Learned"
          plain
          title={item.fact.text}
          detail={item.fact.estimate ? <Tag tone="outline">Estimate</Tag> : null}
          who={byline(item.fact.author, item.fact.agent)}
          at={item.at}
        />
      );
    case "task":
      return (
        <Line
          label={STATUS_LABELS[item.status]}
          strong={item.status === "blocked"}
          title={item.task.title}
          detail={
            item.note ??
            (item.status === "done" && item.factsLearned > 0
              ? `${item.factsLearned} facts learned`
              : null)
          }
          who={byline(item.author, item.agent)}
          at={item.at}
        />
      );
    case "claim":
      return (
        <Line
          label="Claimed"
          title={item.task.title}
          detail={
            item.claim.live
              ? `Until ${formatTime(item.claim.until)}`
              : `Until ${formatDateTime(item.claim.until)}, now ended`
          }
          who={byline(item.claim.member, item.claim.agent)}
          at={item.at}
        />
      );
    case "handoff":
      return (
        <Line
          label="Handoff"
          title={item.handoff.task.title}
          detail={
            <>
              <span style={{ display: "block" }}>Done: {item.handoff.done}</span>
              <span style={{ display: "block" }}>Left: {item.handoff.remaining}</span>
            </>
          }
          who={byline(item.handoff.author, item.handoff.agent)}
          at={item.at}
        />
      );
    case "workItem":
      return (
        <Line
          label={item.change === "opened" ? "Opened" : "Closed"}
          title={<a href={links.tab(project, "work")}>{item.workItem.title}</a>}
          who={item.author.name}
          at={item.at}
        />
      );
    case "renamed":
      return (
        <Line
          label={item.target === "workItem" ? "Renamed work" : "Renamed task"}
          title={<a href={links.tab(project, "work")}>{item.item.title}</a>}
          who={item.author.name}
          at={item.at}
        />
      );
    case "setup":
      return (
        <Line
          label={`${SETUP_CHANGES[item.change]} ${item.what === "skill" ? "skill" : "MCP server"}`}
          title={
            item.change === "removed" ? (
              item.name
            ) : (
              <a href={links.tab(project, "settings")}>{item.name}</a>
            )
          }
          who={item.author.name}
          at={item.at}
        />
      );
  }
}

/** A list of changes. */
export function ChangeLines({
  items,
  project,
  label,
}: {
  items: ChangeItem[];
  project: string;
  label: string;
}) {
  return (
    <ul className={styles.lines} aria-label={label}>
      {items.map((item) => (
        <ChangeLine key={`${item.kind}-${item.at}-${keyOf(item)}`} item={item} project={project} />
      ))}
    </ul>
  );
}

function keyOf(item: ChangeItem): string {
  switch (item.kind) {
    case "decision":
      return item.decision.id;
    case "fact":
      return item.fact.id;
    case "task":
      return `${item.task.id}-${item.status}`;
    case "claim":
      return item.claim.id;
    case "handoff":
      return item.handoff.id;
    case "workItem":
      return `${item.workItem.id}-${item.change}`;
    case "renamed":
      return `${item.item.id}-renamed`;
    case "setup":
      return item.id;
  }
}
