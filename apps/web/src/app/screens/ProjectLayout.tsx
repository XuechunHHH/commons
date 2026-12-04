// The frame of every project screen: the project's name and goal, its tabs,
// and the status bar with the time of its last change.

import type { ReactNode } from "react";
import { useApi, useNow } from "../api";
import layout from "../layout.module.css";
import { links, type ProjectTab } from "../router";
import { Shell } from "../Shell";
import { count, formatDay } from "../ui/format";
import { Note, Skeleton } from "../ui/ui";

const TAB_LABELS: Record<ProjectTab, string> = {
  brief: "Brief",
  work: "Work",
  decisions: "Decisions",
  time: "Time",
  agent: "Agent",
  settings: "Settings",
};

/** A project screen. `tab` is null on a page under a tab, such as one decision. */
export function ProjectLayout({
  project,
  tab,
  children,
}: {
  project: string;
  tab: ProjectTab | null;
  children: ReactNode;
}) {
  const now = useNow();
  const header = useApi("header", { project });
  return (
    <Shell now={now} lastChange={header.state === "ready" ? header.data.lastChange : null}>
      {header.state === "loading" ? (
        <Skeleton lines={3} label="Opening the project" />
      ) : header.state === "error" ? (
        <Note tone="error" title="This project couldn't be opened">
          {header.error.message} <a href={links.home()}>Back to your projects</a>
        </Note>
      ) : (
        <>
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
          </div>
          <nav aria-label="Project">
            <ul className={layout.tabs}>
              {(Object.keys(TAB_LABELS) as ProjectTab[]).map((name) => (
                <li key={name}>
                  <a
                    className={layout.tab}
                    href={links.tab(project, name)}
                    aria-current={tab === name ? "page" : undefined}
                  >
                    {TAB_LABELS[name]}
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
