// Home: every project on this device, and what needs attention across them.
// The page asks the worker, which queries each project's own store and
// combines the answers, so no server is involved.

import { type FormEvent, useState } from "react";
import type { Overview } from "../../shared/protocol";
import { useApi, useClient, useNow } from "../api";
import { links, navigate } from "../router";
import { Shell } from "../Shell";
import { agentName, byline, count, formatDay } from "../ui/format";
import {
  Button,
  Dialog,
  dialogActionsClass,
  Empty,
  Field,
  inputClass,
  Note,
  Skeleton,
} from "../ui/ui";
import { ImportButton } from "./ImportButton";
import styles from "./screens.module.css";

function NewProject({ open, onClose }: { open: boolean; onClose: () => void }) {
  const client = useClient();
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { id } = await client.call("createProject", { name, goal });
      onClose();
      navigate({ name: "project", project: id, tab: "brief" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} title="New project" onClose={onClose}>
      <form className={styles.form} onSubmit={submit}>
        <Field label="Name" error={error}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={200}
              autoComplete="off"
              data-autofocus=""
            />
          )}
        </Field>
        <Field label="Goal" hint="One line on what the project is for. Every agent reads it first.">
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              autoComplete="off"
            />
          )}
        </Field>
        <div className={dialogActionsClass}>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={busy || name.trim() === ""}>
            Create project
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function AgentsTogether({ overview }: { overview: Overview }) {
  const agents = overview.agents.slice(0, 2);
  if (agents.length === 0) {
    return null;
  }
  const project = agents[0]?.projectName ?? "";
  return (
    <section className={styles.panel} aria-labelledby="agents-title">
      <h2 id="agents-title" style={{ fontSize: "var(--t-lg)" }}>
        Two agents, one memory
      </h2>
      <ul className={styles.list}>
        {agents.map((agent) => (
          <li key={`${agent.member.id}-${agent.agent}-${agent.project}`} className={styles.row}>
            <span>
              <strong style={{ fontWeight: 550 }}>{byline(agent.member, agent.agent)}</strong>
            </span>
            <span className={styles.muted}>{agent.projectName}</span>
          </li>
        ))}
      </ul>
      <p className={styles.muted}>
        {agents.map((agent) => agentName(agent.agent)).join(" and ")} read and write the same{" "}
        {project} memory, so neither redoes what the other learned.
      </p>
    </section>
  );
}

/** The home screen's content, for a loaded overview. */
export function HomeView({ overview, onNew }: { overview: Overview; onNew: () => void }) {
  const decisions = overview.decisionsThisWeek;
  const attention = overview.blocked.length + overview.leftBehind.length;
  return (
    <div className={styles.stack}>
      <section className={styles.section} style={{ gap: "var(--s-5)" }}>
        <h1 className={styles.display}>One memory for your team and its agents.</h1>
        <p className={styles.lede}>
          Decisions, facts with their sources, and work, kept in this browser and shared only with
          the people you invite. Nothing to install.
        </p>
      </section>

      <div className={styles.columns}>
        <div className={styles.stack} style={{ gap: "var(--s-7)" }}>
          <section className={styles.section} aria-labelledby="projects-title">
            <div className={styles.sectionHead}>
              <h2 id="projects-title">Projects on this device</h2>
              <div style={{ display: "flex", gap: 8 }}>
                <ImportButton />
                <Button variant="primary" onClick={onNew}>
                  New project
                </Button>
              </div>
            </div>
            {overview.projects.length === 0 ? (
              <Empty title="No projects yet" action={<Button onClick={onNew}>New project</Button>}>
                Start one, or import a project file.
              </Empty>
            ) : (
              <div className={styles.cards}>
                {overview.projects.map((project) => (
                  <a key={project.id} className={styles.card} href={links.tab(project.id, "brief")}>
                    <span className={styles.cardMeta}>
                      {project.sample ? <span>Sample project</span> : <span>Your project</span>}
                      {project.lastChange ? (
                        <span>Changed {formatDay(project.lastChange)}</span>
                      ) : null}
                    </span>
                    <span className={styles.cardTitle}>{project.name}</span>
                    {project.goal ? <span className={styles.cardText}>{project.goal}</span> : null}
                    <span className={styles.cardMeta}>
                      <span>{count(project.members.length, "member")}</span>
                      <span>{count(project.openWorkItems, "open work item")}</span>
                      <span>{count(project.openTasks, "open task")}</span>
                      {project.blocked > 0 ? <span>{project.blocked} blocked</span> : null}
                    </span>
                  </a>
                ))}
              </div>
            )}
          </section>

          <section className={styles.section} aria-labelledby="attention-title">
            <div className={styles.sectionHead}>
              <h2 id="attention-title">Needs attention</h2>
              <span className={styles.sectionNote}>{count(attention, "item")}</span>
            </div>
            {attention === 0 ? (
              <p className={styles.muted}>Nothing is blocked, and no closed work has open tasks.</p>
            ) : (
              <ul className={styles.lines}>
                {overview.blocked.map(({ project, task, workItemTitle }) => (
                  <li key={task.id} className={styles.line}>
                    <span className={`${styles.lineLabel} ${styles.lineLabelAccent}`}>Blocked</span>
                    <span className={styles.lineBody}>
                      <span className={styles.lineTitle}>
                        <a href={links.tab(project, "work")}>{task.title}</a>
                      </span>
                      {task.statusNote ? (
                        <span className={styles.lineDetail}>{task.statusNote}</span>
                      ) : null}
                    </span>
                    <span className={styles.lineMeta}>{workItemTitle}</span>
                  </li>
                ))}
                {overview.leftBehind.map(({ project, task, workItemTitle }) => (
                  <li key={task.id} className={styles.line}>
                    <span className={styles.lineLabel}>Left open</span>
                    <span className={styles.lineBody}>
                      <span className={styles.lineTitle}>
                        <a href={links.tab(project, "work")}>{task.title}</a>
                      </span>
                      <span className={styles.lineDetail}>
                        Still {task.status} in {workItemTitle}, which is closed. Move it to open
                        work.
                      </span>
                    </span>
                    <span className={styles.lineMeta}>Closed work</span>
                  </li>
                ))}
                {overview.staleSummaries.map((stale) => (
                  <li key={`${stale.project}-${stale.summary}`} className={styles.line}>
                    <span className={styles.lineLabel}>Stale</span>
                    <span className={styles.lineBody}>
                      <span className={styles.lineTitle}>{stale.summary}</span>
                      <span className={styles.lineDetail}>{stale.reason}</span>
                    </span>
                    <span className={styles.lineMeta}>{stale.projectName}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className={styles.aside} aria-label="Across projects">
          <AgentsTogether overview={overview} />
          <section className={styles.section} aria-labelledby="week-title">
            <h2 id="week-title" style={{ fontSize: "var(--t-lg)" }}>
              Decisions this week
            </h2>
            {decisions.length === 0 ? (
              <p className={styles.muted}>No decisions in the last 7 days.</p>
            ) : (
              <ul className={styles.list}>
                {decisions.slice(0, 6).map(({ project, projectName, decision }) => (
                  <li key={decision.id} style={{ display: "grid", gap: 2 }}>
                    <a href={links.decision(project, decision.id)}>{decision.choice}</a>
                    <span className={styles.muted}>
                      {projectName} · {decision.author.name} · {formatDay(decision.at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}

/** The home screen. */
export function Home() {
  const now = useNow();
  const overview = useApi("overview", { now });
  const [creating, setCreating] = useState(false);
  const lastChange =
    overview.state === "ready"
      ? Math.max(0, ...overview.data.projects.map((project) => project.lastChange ?? 0)) || null
      : null;
  return (
    <Shell now={now} lastChange={lastChange}>
      {overview.state === "loading" ? (
        <Skeleton lines={6} label="Opening your projects" />
      ) : overview.state === "error" ? (
        <Note tone="error" title="Your projects couldn't be opened">
          {overview.error.message}
        </Note>
      ) : (
        <HomeView overview={overview.data} onNew={() => setCreating(true)} />
      )}
      <NewProject open={creating} onClose={() => setCreating(false)} />
    </Shell>
  );
}
