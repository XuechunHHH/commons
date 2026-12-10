// Work items: each with its goal, requirements, decisions, and tasks.
// Closing one asks where each open task goes, so no task is left behind.

import type { TaskStatus } from "@commons/core";
import { type FormEvent, useState } from "react";
import type { TaskCard, WorkItemDetail } from "../../shared/protocol";
import { useApi, useClient, useHello, useNow } from "../api";
import { links } from "../router";
import { byline, count, formatDay, formatTime, STATUS_LABELS } from "../ui/format";
import {
  Button,
  Dialog,
  dialogActionsClass,
  Empty,
  Field,
  inputClass,
  Note,
  Skeleton,
  Tag,
} from "../ui/ui";
import styles from "./screens.module.css";
import work from "./work.module.css";

/** How many hours the Claim button claims a task for. */
export const CLAIM_HOURS = 2;

const STATUSES = Object.keys(STATUS_LABELS) as TaskStatus[];

function useAction() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run };
}

/**
 * A task's actions: its status, and Claim or Release. In a closed work
 * item, an open task gets a "Move to" select instead of Claim: the move is
 * recorded as another close of that work item, which core accepts, so the
 * task goes on in open work. The board's item panel shows the same actions.
 */
export function TaskControls({
  project,
  task,
  closedIn,
}: {
  project: string;
  task: TaskCard;
  closedIn?: { workItem: string; targets: { id: string; title: string }[] } | undefined;
}) {
  const client = useClient();
  const hello = useHello();
  const { error, busy, run } = useAction();
  const [blocking, setBlocking] = useState(false);
  const [why, setWhy] = useState("");
  const live = task.claims.filter((claim) => claim.live);
  const mine = live.find((claim) => claim.member.id === hello?.me.id);
  // Someone else's live claim means "pick something else", so there is no Claim button.
  const theirs = live.find((claim) => claim.member.id !== hello?.me.id);
  const claimMs = CLAIM_HOURS * (hello?.hourMs ?? 0);
  const setStatus = (status: TaskStatus, note: string | null) =>
    run(() => client.call("setTaskStatus", { project, task: task.id, status, note }));
  return (
    <div className={work.taskActions}>
      <label className="visually-hidden" htmlFor={`status-${task.id}`}>
        Status of {task.title}
      </label>
      <select
        id={`status-${task.id}`}
        className={`${inputClass} ${work.select}`}
        value={task.status}
        disabled={busy}
        onChange={(event) => {
          const status = event.target.value as TaskStatus;
          if (status === "blocked") {
            setBlocking(true);
          } else {
            void setStatus(status, null);
          }
        }}
      >
        {STATUSES.map((status) => (
          <option key={status} value={status}>
            {STATUS_LABELS[status]}
          </option>
        ))}
      </select>
      {task.status !== "done" && closedIn !== undefined ? (
        closedIn.targets.length > 0 ? (
          <>
            <label className="visually-hidden" htmlFor={`move-${task.id}`}>
              Move {task.title} to
            </label>
            <select
              id={`move-${task.id}`}
              className={`${inputClass} ${work.select}`}
              value=""
              disabled={busy}
              onChange={(event) => {
                const to = event.target.value;
                if (to !== "") {
                  void run(() =>
                    client.call("closeWorkItem", {
                      project,
                      workItem: closedIn.workItem,
                      moves: [{ task: task.id, to }],
                    }),
                  );
                }
              }}
            >
              <option value="">Move to…</option>
              {closedIn.targets.map((target) => (
                <option key={target.id} value={target.id}>
                  {target.title}
                </option>
              ))}
            </select>
          </>
        ) : null
      ) : task.status !== "done" ? (
        mine ? (
          <Button
            size="small"
            variant="quiet"
            disabled={busy}
            onClick={() => run(() => client.call("release", { project, claim: mine.id }))}
          >
            Release
          </Button>
        ) : theirs ? null : (
          <Button
            size="small"
            variant="quiet"
            disabled={busy || claimMs === 0}
            aria-label={`Claim ${task.title} for ${CLAIM_HOURS} hours`}
            onClick={() =>
              run(() =>
                client.call("claim", { project, task: task.id, until: Date.now() + claimMs }),
              )
            }
          >
            Claim
          </Button>
        )
      ) : null}
      {error ? (
        <span className={`${styles.muted} ${work.actionError}`} role="alert">
          {error}
        </span>
      ) : null}
      <Dialog open={blocking} title="Why is it blocked?" onClose={() => setBlocking(false)}>
        <form
          className={styles.form}
          onSubmit={async (event) => {
            event.preventDefault();
            if (await setStatus("blocked", why)) {
              setBlocking(false);
              setWhy("");
            }
          }}
        >
          <Field label="Reason" hint="Teammates and agents see this on the home page.">
            {(props) => (
              <input
                {...props}
                className={inputClass}
                value={why}
                onChange={(event) => setWhy(event.target.value)}
                required
                data-autofocus=""
              />
            )}
          </Field>
          <div className={dialogActionsClass}>
            <Button variant="primary" type="submit" disabled={busy || why.trim() === ""}>
              Mark blocked
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

/** One task: its status, what it says, its claims, and its actions. */
function TaskRow({
  project,
  task,
  closedIn,
}: {
  project: string;
  task: TaskCard;
  closedIn?: { workItem: string; targets: { id: string; title: string }[] } | undefined;
}) {
  const live = task.claims.filter((claim) => claim.live);
  return (
    <li className={work.task}>
      <span className={`${work.status} ${work[`status_${task.status}`]}`} aria-hidden="true" />
      <div className={work.taskBody}>
        <span className={work.taskTitle}>{task.title}</span>
        <span className={styles.muted}>
          {task.statusNote ? `${task.statusNote} ` : ""}
          {live.map(
            (claim) =>
              `Claimed by ${byline(claim.member, claim.agent)} until ${formatTime(claim.until)}. `,
          )}
          {task.factsLearned > 0 ? `${count(task.factsLearned, "fact")} learned.` : ""}
        </span>
      </div>
      <TaskControls project={project} task={task} closedIn={closedIn} />
    </li>
  );
}

function AddTask({ project, workItem }: { project: string; workItem: string }) {
  const client = useClient();
  const hello = useHello();
  const [title, setTitle] = useState("");
  const { error, busy, run } = useAction();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => client.call("createTask", { project, title, workItem }))) {
      setTitle("");
    }
  };
  return (
    <form className={work.addTask} onSubmit={submit}>
      <label className="visually-hidden" htmlFor={`add-${workItem}`}>
        New task
      </label>
      <input
        id={`add-${workItem}`}
        className={inputClass}
        placeholder="Add a task"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        maxLength={hello?.limits.name}
        aria-describedby={error ? `add-${workItem}-error` : undefined}
      />
      <Button type="submit" size="small" disabled={busy || title.trim() === ""}>
        Add
      </Button>
      {error ? (
        <span id={`add-${workItem}-error`} className={styles.muted} role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}

function CloseWorkItem({
  project,
  item,
  open,
  others,
  onClose,
}: {
  project: string;
  item: WorkItemDetail;
  open: boolean;
  others: WorkItemDetail[];
  onClose: () => void;
}) {
  const client = useClient();
  const openTasks = item.tasks.filter((task) => task.status !== "done");
  const [moves, setMoves] = useState<Record<string, string>>({});
  const { error, busy, run } = useAction();
  const ready = openTasks.every((task) => moves[task.id]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const list = openTasks.map((task) => ({ task: task.id, to: moves[task.id] ?? "" }));
    if (
      await run(() => client.call("closeWorkItem", { project, workItem: item.id, moves: list }))
    ) {
      onClose();
    }
  };
  return (
    <Dialog open={open} title={`Close ${item.title}`} onClose={onClose}>
      <form className={styles.form} onSubmit={submit}>
        {openTasks.length === 0 ? (
          <p>Every task is done. Closing keeps the work item and its history.</p>
        ) : others.length === 0 ? (
          <Note title="Open another work item first">
            {count(openTasks.length, "task is", "tasks are")} still open, and there is no other open
            work item to move {openTasks.length === 1 ? "it" : "them"} to.
          </Note>
        ) : (
          <>
            <p>Each open task moves to another open work item, so nothing is left behind.</p>
            {openTasks.map((task) => (
              <Field key={task.id} label={task.title}>
                {(props) => (
                  <select
                    {...props}
                    className={inputClass}
                    value={moves[task.id] ?? ""}
                    onChange={(event) => setMoves({ ...moves, [task.id]: event.target.value })}
                    required
                  >
                    <option value="">Move to…</option>
                    {others.map((other) => (
                      <option key={other.id} value={other.id}>
                        {other.title}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            ))}
          </>
        )}
        {error ? <Note tone="error">{error}</Note> : null}
        <div className={dialogActionsClass}>
          <Button
            variant="primary"
            type="submit"
            disabled={busy || !ready || (openTasks.length > 0 && others.length === 0)}
          >
            Close work item
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function WorkItemPanel({
  project,
  item,
  openItems,
}: {
  project: string;
  item: WorkItemDetail;
  openItems: WorkItemDetail[];
}) {
  const [closing, setClosing] = useState(false);
  const done = item.tasks.filter((task) => task.status === "done").length;
  return (
    <article className={work.item} aria-labelledby={`wi-${item.id}`}>
      <header className={work.itemHead}>
        <div style={{ display: "grid", gap: 4 }}>
          <h2 id={`wi-${item.id}`}>{item.title}</h2>
          <span className={styles.muted}>
            Opened {formatDay(item.opened)}
            {item.closed ? `, closed ${formatDay(item.closed)}` : ""} · {done} of{" "}
            {item.tasks.length} tasks done
          </span>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {item.status === "closed" ? <Tag>Closed</Tag> : null}
          {item.status === "open" ? (
            <Button size="small" variant="quiet" onClick={() => setClosing(true)}>
              Mark closed
            </Button>
          ) : null}
        </div>
      </header>
      {item.goal ? <p className={work.goal}>{item.goal}</p> : null}
      {item.sections.map((section) => (
        <section
          key={section.heading}
          aria-label={`${section.heading} of ${item.title}`}
          className={work.block}
        >
          <h3 className={work.blockTitle}>{section.heading}</h3>
          <p className={work.sectionText}>{section.text}</p>
        </section>
      ))}
      {item.decisions.length > 0 ? (
        <section aria-label={`Decisions in ${item.title}`} className={work.block}>
          <h3 className={work.blockTitle}>Decisions</h3>
          <ul className={styles.list}>
            {item.decisions.map((decision) => (
              <li key={decision.id} className={styles.row}>
                <a href={links.decision(project, decision.id)}>{decision.choice}</a>
                <span className={styles.muted} style={{ whiteSpace: "nowrap" }}>
                  {decision.current ? formatDay(decision.at) : "Replaced"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section aria-label={`Tasks in ${item.title}`} className={work.block}>
        <h3 className={work.blockTitle}>Tasks</h3>
        {item.tasks.length === 0 ? <p className={styles.muted}>No tasks yet.</p> : null}
        <ul className={work.tasks}>
          {item.tasks.map((task) => (
            <TaskRow
              key={task.id}
              project={project}
              task={task}
              closedIn={
                item.status === "closed"
                  ? {
                      workItem: item.id,
                      targets: openItems.map((open) => ({ id: open.id, title: open.title })),
                    }
                  : undefined
              }
            />
          ))}
        </ul>
        {item.status === "open" ? <AddTask project={project} workItem={item.id} /> : null}
        {item.continuedIn.length > 0 ? (
          <p className={styles.muted}>
            Open tasks moved to {item.continuedIn.map((next) => next.title).join(", ")}.
          </p>
        ) : null}
      </section>
      <CloseWorkItem
        project={project}
        item={item}
        open={closing}
        others={openItems.filter((other) => other.id !== item.id)}
        onClose={() => setClosing(false)}
      />
    </article>
  );
}

function NewWorkItem({
  project,
  open,
  onClose,
}: {
  project: string;
  open: boolean;
  onClose: () => void;
}) {
  const client = useClient();
  const hello = useHello();
  const header = useApi("header", open ? { project } : null);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [sections, setSections] = useState<Record<string, string>>({});
  const { error, busy, run } = useAction();
  // The project's template sets the sections a work item asks for, such as Requirements.
  const headings = header.state === "ready" ? (header.data.template?.sections ?? []) : [];
  return (
    <Dialog open={open} title="New work item" onClose={onClose}>
      <form
        className={styles.form}
        onSubmit={async (event) => {
          event.preventDefault();
          const filled = headings.map((heading) => ({ heading, text: sections[heading] ?? "" }));
          if (
            await run(() => client.call("openWorkItem", { project, title, goal, sections: filled }))
          ) {
            setTitle("");
            setGoal("");
            setSections({});
            onClose();
          }
        }}
      >
        <Field label="Title" error={error}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              required
              maxLength={hello?.limits.name}
              data-autofocus=""
            />
          )}
        </Field>
        <Field label="Goal" hint="What done looks like, in a sentence.">
          {(props) => (
            <textarea
              {...props}
              className={inputClass}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              maxLength={hello?.limits.text}
            />
          )}
        </Field>
        {headings.map((heading) => (
          <Field key={heading} label={heading} hint="Optional. You can fill it in later.">
            {(props) => (
              <textarea
                {...props}
                className={inputClass}
                value={sections[heading] ?? ""}
                onChange={(event) => setSections({ ...sections, [heading]: event.target.value })}
                maxLength={hello?.limits.text}
              />
            )}
          </Field>
        ))}
        <div className={dialogActionsClass}>
          <Button variant="primary" type="submit" disabled={busy || title.trim() === ""}>
            Open work item
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The work items' content. */
export function WorkView({ project, items }: { project: string; items: WorkItemDetail[] }) {
  const [creating, setCreating] = useState(false);
  const open = items.filter((item) => item.status === "open");
  const closed = items.filter((item) => item.status === "closed");
  return (
    <div className={`${styles.stack} ${styles.column}`} style={{ gap: "var(--s-6)" }}>
      <div className={styles.sectionHead}>
        <p className={styles.muted}>
          {count(open.length, "open work item")}, {closed.length} closed
        </p>
        <Button variant="primary" onClick={() => setCreating(true)}>
          New work item
        </Button>
      </div>
      {items.length === 0 ? (
        <Empty
          title="No work items yet"
          action={<Button onClick={() => setCreating(true)}>New work item</Button>}
        >
          A work item holds one piece of work: its goal, its decisions, and its tasks.
        </Empty>
      ) : null}
      {open.map((item) => (
        <WorkItemPanel key={item.id} project={project} item={item} openItems={open} />
      ))}
      {closed.length > 0 ? (
        <section className={styles.section} aria-labelledby="closed-title">
          <h2 id="closed-title" className={work.closedTitle}>
            Closed
          </h2>
          {closed.map((item) => (
            <WorkItemPanel key={item.id} project={project} item={item} openItems={open} />
          ))}
        </section>
      ) : null}
      <NewWorkItem project={project} open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

/** The work screen. */
export function Work({ project }: { project: string }) {
  const now = useNow();
  const items = useApi("workItems", { project, now });
  if (items.state === "loading") {
    return <Skeleton lines={8} label="Loading the work" />;
  }
  if (items.state === "error") {
    return (
      <Note tone="error" title="The work couldn't be loaded">
        {items.error.message}
      </Note>
    );
  }
  return <WorkView project={project} items={items.data} />;
}
