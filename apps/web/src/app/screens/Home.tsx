// Home: every project on this device, and what needs attention across them.
// The page asks the worker, which queries each project's own store and
// combines the answers, so no server is involved.

import { type FormEvent, useEffect, useState } from "react";
import type { Overview } from "../../shared/protocol";
import { NEW_PROJECT_HASH } from "../../shared/routes";
import { useApi, useClient, useHello, useNow } from "../api";
import { links, navigate, replaceRoute } from "../router";
import { Shell } from "../Shell";
import { agentName, byline, count, formatDay, STATUS_LABELS } from "../ui/format";
import { SourceMark } from "../ui/SourceMark";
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
import { COLUMN_LABELS } from "./Board";
import { ImportButton } from "./ImportButton";
import styles from "./screens.module.css";

/**
 * The template picker: core's built-in templates, each with what it gives a
 * project. An empty value means the worker's default, which it lists first.
 */
function TemplatePicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const templates = useApi("templates", {});
  if (templates.state === "loading") {
    return <Skeleton lines={2} label="Loading the templates" />;
  }
  if (templates.state === "error") {
    return <Note tone="error">{templates.error.message}</Note>;
  }
  const picked = value === "" ? templates.data[0]?.id : value;
  return (
    <fieldset className={styles.choices}>
      <legend className={styles.choicesLegend}>Template</legend>
      {templates.data.map((template) => (
        <label key={template.id} className={styles.choice}>
          <input
            type="radio"
            name="template"
            value={template.id}
            checked={picked === template.id}
            onChange={() => onChange(template.id)}
          />
          <span className={styles.choiceBody}>
            <span className={styles.choiceTitle}>{template.name}</span>
            <span className={styles.muted}>
              {template.sections.length > 0
                ? `Work items have ${template.sections.join(", ")}.`
                : "Tasks and decisions, nothing more."}{" "}
              {count(template.rules.length, "working rule")}.
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function NewProject({ open, onClose }: { open: boolean; onClose: () => void }) {
  const client = useClient();
  const hello = useHello();
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [template, setTemplate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { id } = await client.call("createProject", { name, goal, template });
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
              maxLength={hello?.limits.name}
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
              maxLength={hello?.limits.text}
              autoComplete="off"
            />
          )}
        </Field>
        {open ? <TemplatePicker value={template} onChange={setTemplate} /> : null}
        <div className={dialogActionsClass}>
          <Button variant="primary" type="submit" disabled={busy || name.trim() === ""}>
            Create project
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

const NUMBER_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six"];

/** "Two", or the digits past the words this page needs. */
export function numberWord(n: number): string {
  return NUMBER_WORDS[n] ?? String(n);
}

type AgentGroup = {
  member: Overview["agents"][number]["member"];
  projectName: string;
  agents: string[];
};

/**
 * The person whose agents best show one shared memory: the one with the most
 * agents writing to the same project. Ties go to the first in the list.
 */
export function agentGroup(overview: Overview): AgentGroup | null {
  const groups = new Map<string, AgentGroup>();
  for (const entry of overview.agents) {
    const key = `${entry.member.id}\u0000${entry.project}`;
    const group = groups.get(key) ?? {
      member: entry.member,
      projectName: entry.projectName,
      agents: [],
    };
    group.agents.push(entry.agent);
    groups.set(key, group);
  }
  let best: AgentGroup | null = null;
  for (const group of groups.values()) {
    if (best === null || group.agents.length > best.agents.length) {
      best = group;
    }
  }
  return best;
}

/** The first screen's proof: one person's agents writing to one memory. */
function AgentsTogether({ overview }: { overview: Overview }) {
  const group = agentGroup(overview);
  if (group === null) {
    return null;
  }
  const names = group.agents.map(agentName);
  const many = names.length > 1;
  return (
    <section className={`${styles.panel} ${styles.agentsCard}`} aria-labelledby="agents-title">
      <h2 id="agents-title" style={{ fontSize: "var(--t-lg)" }}>
        {many ? `${numberWord(names.length)} agents, one memory` : "An agent with a memory"}
      </h2>
      <ul className={styles.list}>
        {group.agents.map((agent) => (
          <li key={agent} className={styles.row}>
            <strong style={{ fontWeight: 550 }}>{byline(group.member, agent)}</strong>
            <span className={styles.muted}>{group.projectName}</span>
          </li>
        ))}
      </ul>
      <p className={styles.muted}>
        {many
          ? `${group.member.name}'s ${names.slice(0, -1).join(", ")} and ${names.at(-1)} read and write the same ${group.projectName} memory, so ${names.length === 2 ? "neither redoes what the other" : "no agent redoes what another"} learned.`
          : `${group.member.name}'s ${names[0]} keeps what it learns in ${group.projectName}, where the next agent starts from it.`}
      </p>
    </section>
  );
}

/** "From your sources": imported items new to the memory since the last visit. */
function FromSources({ overview }: { overview: Overview }) {
  const updates = overview.fromSources;
  if (updates.length === 0) {
    return null;
  }
  return (
    <section className={styles.section} aria-labelledby="sources-title">
      <div className={styles.sectionHead}>
        <h2 id="sources-title">From your sources</h2>
        <span className={styles.sectionNote}>
          {overview.sourcesWindow === "since" ? "New since your last visit" : "The latest"}
        </span>
      </div>
      <ul className={styles.lines}>
        {updates.map(({ project, projectName, item }) => {
          const updated = Date.parse(item.updatedAt);
          return (
            <li key={`${project}-${item.id}`} className={styles.line}>
              <span className={styles.lineLabel}>{COLUMN_LABELS[item.column]}</span>
              <span className={styles.lineBody}>
                <span className={styles.lineTitle}>
                  <a href={links.board(project, { item: item.id })}>{item.title}</a>
                </span>
                <span className={styles.lineDetail}>
                  <SourceMark origin={item.system} type={item.type} number={item.number} />
                </span>
              </span>
              <span className={styles.lineMeta}>
                {projectName}
                {Number.isNaN(updated) ? "" : ` · ${formatDay(updated)}`}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The home screen's content, for a loaded overview. */
export function HomeView({ overview, onNew }: { overview: Overview; onNew: () => void }) {
  const decisions = overview.decisionsThisWeek;
  const attention = overview.blocked.length + overview.leftBehind.length;
  return (
    <div className={styles.stack}>
      <div className={styles.hero}>
        <section className={styles.section} style={{ gap: "var(--s-5)" }}>
          <h1 className={styles.display}>One memory for your team and its agents.</h1>
          <p className={styles.lede}>
            Decisions, facts with their sources, and work, kept in this browser and shared only with
            the people you invite. Nothing to install.
          </p>
        </section>
        <AgentsTogether overview={overview} />
      </div>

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

          <FromSources overview={overview} />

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
                        Still {STATUS_LABELS[task.status].toLowerCase()} in {workItemTitle}, which
                        is closed. <a href={links.tab(project, "work")}>Move it to open work</a>.
                      </span>
                    </span>
                    <span className={styles.lineMeta}>{workItemTitle}</span>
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
          <section className={styles.section} aria-labelledby="week-title">
            <h2 id="week-title" style={{ fontSize: "var(--t-lg)" }}>
              {overview.decisionsWindow === "week" ? "Decisions this week" : "Recent decisions"}
            </h2>
            {overview.decisionsWindow === "recent" && decisions.length > 0 ? (
              <p className={styles.muted}>None in the last 7 days. The latest:</p>
            ) : null}
            {decisions.length === 0 ? (
              <p className={styles.muted}>No decisions yet.</p>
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

/**
 * The home screen. `startCreating` opens the new-project dialog, for the
 * landing page's "Start a project" link (`#/new`): on the first render, and
 * whenever the address changes to `#/new` while the screen is open.
 */
export function Home({ startCreating = false }: { startCreating?: boolean }) {
  const now = useNow();
  const overview = useApi("overview", { now });
  const [creating, setCreating] = useState(startCreating);
  // A later `#/new` in the same tab (a pasted link, or Forward after closing)
  // changes only the fragment, and this screen stays mounted: open it then too.
  useEffect(() => {
    const onChange = () => {
      if (window.location.hash === NEW_PROJECT_HASH) {
        setCreating(true);
      }
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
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
      <NewProject
        open={creating}
        onClose={() => {
          setCreating(false);
          // Closing it leaves `#/new`, so a reload doesn't open it again,
          // and the route changes too, so a later `#/new` opens it again.
          if (window.location.hash === NEW_PROJECT_HASH) {
            replaceRoute({ name: "home" });
          }
        }}
      />
    </Shell>
  );
}
