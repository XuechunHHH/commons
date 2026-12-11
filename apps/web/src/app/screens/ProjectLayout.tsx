// The frame of every project screen: the project's name and goal, its tabs,
// and the status bar with the time of its last change. The Brief shows the
// whole header; every other tab shows the name on one line.

import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import type { ProjectSyncView } from "../../shared/protocol";
import { useApi, useNotices, useNow } from "../api";
import layout from "../layout.module.css";
import { links, PROJECT_TABS, type ProjectTab } from "../router";
import { Shell } from "../Shell";
import { count, formatDay } from "../ui/format";
import { Note, Skeleton } from "../ui/ui";
import { CopiedNote, CopySample } from "./CopySample";

const TAB_LABELS: Record<ProjectTab, string> = {
  brief: "Brief",
  work: "Work",
  board: "Board",
  updates: "Updates",
  decisions: "Decisions",
  time: "Time",
  agent: "Agent",
  settings: "Settings",
};

/** A project screen. A page under a tab, such as one decision, passes that tab. */
export function ProjectLayout({
  project,
  tab,
  children,
}: {
  project: string;
  tab: ProjectTab;
  children: ReactNode;
}) {
  const now = useNow();
  const header = useApi("header", { project });
  // The worker sends each change of this project's sync, so the status bar follows it live.
  const [liveSync, setLiveSync] = useState<ProjectSyncView | null | undefined>(undefined);
  useNotices((notice) => {
    if (notice.kind === "sync" && notice.project === project) {
      setLiveSync(notice.status);
    }
  });
  const sync = liveSync ?? (header.state === "ready" ? header.data.sync : undefined);
  // On a phone the tabs scroll sideways, so the current one is brought into view.
  const current = useRef<HTMLAnchorElement>(null);
  const ready = header.state === "ready";
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new tab moves the current link, so it scrolls again
  useEffect(() => {
    if (ready) {
      current.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [ready, tab]);
  return (
    <Shell
      now={now}
      lastChange={header.state === "ready" ? header.data.lastChange : null}
      sync={sync}
      sample={header.state === "ready" && header.data.sample}
    >
      {header.state === "loading" ? (
        <Skeleton lines={3} label="Opening the project" />
      ) : header.state === "error" ? (
        <Note tone="error" title="This project couldn't be opened">
          {header.error.message} <a href={links.home()}>Back to your projects</a>
        </Note>
      ) : (
        <>
          {tab === "brief" ? (
            <div className={layout.projectHead}>
              <span className={layout.eyebrow}>
                {header.data.sample
                  ? "Sample project"
                  : header.data.imported
                    ? "Imported from a file, not signed"
                    : "Project"}
              </span>
              <h1>{header.data.name}</h1>
              {header.data.goal ? <p className={layout.goal}>{header.data.goal}</p> : null}
              <p className={layout.headMeta}>
                <span>
                  {header.data.members.map((member) => member.name).join(", ") || "Just you"}
                </span>
                <span>{count(header.data.eventCount, "event")}</span>
                {header.data.lastChange ? (
                  <span>Last change {formatDay(header.data.lastChange)}</span>
                ) : null}
              </p>
              {header.data.sample ? <CopySample /> : <CopiedNote project={project} />}
            </div>
          ) : (
            // Every other tab keeps the screen for its work: the name on one line.
            <div className={layout.projectHeadCompact}>
              <h1 className={layout.compactTitle}>{header.data.name}</h1>
            </div>
          )}
          {sync?.state === "waiting" || sync?.state === "joining" ? (
            <div style={{ marginBottom: "var(--s-6)" }}>
              <Note title="Waiting to be let in">
                This device gets in the next time an admin of the project opens it in Commons. Then
                its history arrives, and your changes reach the team.
              </Note>
            </div>
          ) : null}
          <nav aria-label="Project">
            <ul className={layout.tabs}>
              {PROJECT_TABS.map((name) => (
                <li key={name}>
                  <a
                    className={layout.tab}
                    href={links.tab(project, name)}
                    aria-current={tab === name ? "page" : undefined}
                    ref={tab === name ? current : undefined}
                  >
                    {TAB_LABELS[name]}
                    {name === "updates" && header.data.openUpdates > 0 ? (
                      <span className={layout.badge}>
                        <span aria-hidden="true">{header.data.openUpdates}</span>
                        <span className="visually-hidden">
                          {count(header.data.openUpdates, "open proposal")}
                        </span>
                      </span>
                    ) : null}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          {children}
        </>
      )}
    </Shell>
  );
}
