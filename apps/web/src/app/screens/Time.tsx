// The time slider: the project as it was at any hour, and what changed
// between two hours. Each hour is built from just the events up to then, in
// a fresh in-memory Relate store inside the worker.

import { useEffect, useId, useState } from "react";
import type { ProjectAt, Timeline } from "../../shared/protocol";
import { localHourEnd, localHourStart } from "../../shared/time";
import { useApi } from "../api";
import { links } from "../router";
import { byline, count, formatDay, formatTime, formatWeekday, STATUS_LABELS } from "../ui/format";
import { Empty, Note, Skeleton, Tag } from "../ui/ui";
import { ChangeLines } from "./ChangeLines";
import styles from "./screens.module.css";
import time from "./time.module.css";

/** The end of the local hour that holds `ms`, which the slider snaps to. */
export function endOfHour(ms: number, hour: number): number {
  return localHourEnd(ms, hour);
}

// "Thu, Dec 3, 3 PM": the hour shown is the one that just ended.
function hourLabel(ms: number, hour: number): string {
  return `${formatWeekday(ms)}, ${formatTime(localHourStart(ms, hour) + hour)}`;
}

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function HourSlider({
  label,
  timeline,
  value,
  onChange,
}: {
  label: string;
  timeline: { min: number; max: number; active: number[]; hour: number };
  value: number;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const { hour } = timeline;
  const span = Math.max(1, timeline.max - timeline.min);
  return (
    <div className={time.slider}>
      <div className={time.sliderHead}>
        <label htmlFor={id} className={time.sliderLabel}>
          {label}
        </label>
        <output htmlFor={id} className={time.sliderValue}>
          {hourLabel(value, hour)}
        </output>
      </div>
      <div className={time.track}>
        <div className={time.ticks} aria-hidden="true">
          {timeline.active.map((tick) => (
            <span
              key={tick}
              className={time.tick}
              style={{ left: `${((endOfHour(tick, hour) - timeline.min) / span) * 100}%` }}
            />
          ))}
        </div>
        <input
          id={id}
          type="range"
          className={time.range}
          min={timeline.min}
          max={timeline.max}
          step={hour}
          value={value}
          aria-valuetext={hourLabel(value, hour)}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </div>
      <div className={time.ends} aria-hidden="true">
        <span>{formatDay(timeline.min)}</span>
        <span>{formatDay(timeline.max)}</span>
      </div>
    </div>
  );
}

function AtView({ project, at }: { project: string; at: ProjectAt }) {
  const current = at.decisions.filter((decision) => decision.current);
  const open = at.tasks.filter((task) => task.status !== "done");
  return (
    <div className={time.grid}>
      <section className={styles.section} aria-labelledby="at-decisions">
        <h2 id="at-decisions" style={{ fontSize: "var(--t-lg)" }}>
          Decisions then
        </h2>
        {current.length === 0 ? (
          <p className={styles.muted}>No decisions yet.</p>
        ) : (
          <ul className={styles.list}>
            {current.map((decision) => (
              <li key={decision.id} style={{ display: "grid", gap: 2 }}>
                <a href={links.decision(project, decision.id)}>{decision.choice}</a>
                <span className={styles.muted}>
                  {byline(decision.author, decision.agent)} · {formatDay(decision.at)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {at.decisions.length > current.length ? (
          <p className={styles.muted}>
            {count(at.decisions.length - current.length, "earlier decision")} already replaced.
          </p>
        ) : null}
      </section>
      <section className={styles.section} aria-labelledby="at-tasks">
        <h2 id="at-tasks" style={{ fontSize: "var(--t-lg)" }}>
          Open tasks then
        </h2>
        {open.length === 0 ? (
          <p className={styles.muted}>No open tasks.</p>
        ) : (
          <ul className={styles.list}>
            {open.map((task) => (
              <li key={task.id} className={styles.row}>
                <span>{task.title}</span>
                <Tag tone={task.status === "blocked" ? "accent" : "neutral"}>
                  {STATUS_LABELS[task.status]}
                </Tag>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className={styles.section} aria-labelledby="at-facts">
        <h2 id="at-facts" style={{ fontSize: "var(--t-lg)" }}>
          What the team knew
        </h2>
        <p className={styles.muted}>{count(at.facts.length, "fact")}. The latest:</p>
        <ul className={styles.list}>
          {at.facts.slice(0, 4).map((fact) => (
            <li key={fact.id} style={{ display: "grid", gap: 2 }}>
              <span>{fact.text}</span>
              <span className={styles.muted}>
                {byline(fact.author, fact.agent)} · {formatDay(fact.at)}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** The slider's content, for a loaded timeline. */
export function TimeView({ project, timeline }: { project: string; timeline: Timeline }) {
  const hour = timeline.hourMs;
  const first = timeline.first;
  const last = timeline.last;
  const range =
    first === null || last === null
      ? null
      : {
          min: endOfHour(first, hour),
          max: endOfHour(last, hour),
          active: timeline.activeHours,
          hour,
        };
  // Start the day before the last change, so the slider opens on a real "before".
  const [at, setAt] = useState(() =>
    range === null ? 0 : Math.max(range.min, range.max - 24 * hour),
  );
  const [comparing, setComparing] = useState(false);
  const [to, setTo] = useState(() => range?.max ?? 0);
  const settledAt = useDebounced(at, 120);
  const settledTo = useDebounced(to, 120);
  const state = useApi("timelineAt", range === null ? null : { project, at: settledAt });
  const diff = useApi(
    "diff",
    range === null || !comparing ? null : { project, from: settledAt, to: settledTo },
  );
  if (range === null) {
    return <Empty title="No history yet">Changes appear here as the team works.</Empty>;
  }
  return (
    <div className={styles.stack} style={{ gap: "var(--s-7)" }}>
      <section className={time.panel} aria-labelledby="time-slider-title">
        <h2 id="time-slider-title">Time slider</h2>
        <p className={styles.muted}>
          Move the slider to any hour, such as Dec 3, to see the project as it was then. A mark
          shows an hour with changes.
        </p>
        <HourSlider label="Show the project at" timeline={range} value={at} onChange={setAt} />
        <label className={time.compare}>
          <input
            type="checkbox"
            checked={comparing}
            onChange={(event) => setComparing(event.target.checked)}
          />
          Compare with another hour
        </label>
        {comparing ? (
          <HourSlider label="Compare with" timeline={range} value={to} onChange={setTo} />
        ) : null}
      </section>

      {comparing ? (
        <section className={styles.section} aria-labelledby="diff-title">
          <h2 id="diff-title">
            What changed between {hourLabel(Math.min(settledAt, settledTo), hour)} and{" "}
            {hourLabel(Math.max(settledAt, settledTo), hour)}
          </h2>
          {diff.state === "loading" ? (
            <Skeleton lines={4} label="Comparing" />
          ) : diff.state === "error" ? (
            <Note tone="error">{diff.error.message}</Note>
          ) : diff.data.changes.length === 0 ? (
            <p className={styles.muted}>Nothing changed between these hours.</p>
          ) : (
            <ChangeLines items={diff.data.changes} project={project} label="Differences" />
          )}
        </section>
      ) : null}

      <section
        className={styles.section}
        aria-labelledby="at-title"
        aria-busy={state.state === "loading"}
      >
        <div className={styles.sectionHead}>
          <h2 id="at-title">As of {hourLabel(settledAt, hour)}</h2>
          {state.state === "ready" ? (
            <span className={styles.sectionNote}>
              {count(state.data.eventCount, "event")}, rebuilt in {state.data.buildMs} ms
            </span>
          ) : null}
        </div>
        {state.state === "loading" ? (
          <Skeleton lines={6} label="Rebuilding the project at that hour" />
        ) : state.state === "error" ? (
          <Note tone="error">{state.error.message}</Note>
        ) : (
          <AtView project={project} at={state.data} />
        )}
      </section>
    </div>
  );
}

/** The time slider screen. */
export function Time({ project }: { project: string }) {
  const timeline = useApi("timeline", { project });
  if (timeline.state === "loading") {
    return <Skeleton lines={5} label="Loading the history" />;
  }
  if (timeline.state === "error") {
    return (
      <Note tone="error" title="The history couldn't be loaded">
        {timeline.error.message}
      </Note>
    );
  }
  return <TimeView project={project} timeline={timeline.data} />;
}
