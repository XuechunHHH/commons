// Decisions: every decision, current and replaced, a form to record one
// (optionally replacing another), and one decision's page with the decision
// it replaced, why, and the facts and sources it was based on.

import { type FormEvent, useState } from "react";
import type { DecisionCard, DecisionDetail, FactCard } from "../../shared/protocol";
import { useApi, useClient } from "../api";
import { links, navigate } from "../router";
import { byline, formatDay } from "../ui/format";
import { Button, Empty, Field, inputClass, Note, Skeleton, Tag } from "../ui/ui";
import { Chain, Fact } from "./Chain";
import chainStyles from "./chain.module.css";
import styles from "./screens.module.css";

/** What the decide flow starts with, such as a flagged decision's "Make a new decision". */
export type DecisionDraft = {
  /** The decision it replaces. */
  replaces: string;
  /** The evidence it rests on, with a label for one the fact list doesn't hold, such as an imported item. */
  basedOn: { id: string; label: string } | null;
};

/** The decide flow: a decision, its reason, what it replaces, and what it rests on. */
export function RecordDecision({
  project,
  decisions,
  facts,
  draft,
  onDone,
  onCancel,
}: {
  project: string;
  decisions: DecisionCard[];
  facts: FactCard[];
  draft?: DecisionDraft;
  /** Runs after the decision is recorded. Without it, the page goes to the new decision. */
  onDone?: (id: string) => void;
  onCancel?: () => void;
}) {
  const client = useClient();
  const [choice, setChoice] = useState("");
  const [reason, setReason] = useState("");
  const [replaces, setReplaces] = useState(draft?.replaces ?? "");
  const [basedOn, setBasedOn] = useState(draft?.basedOn?.id ?? "");
  const extra =
    draft?.basedOn && !facts.some((fact) => fact.id === draft.basedOn?.id) ? draft.basedOn : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = decisions.filter((decision) => decision.current);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { id } = await client.call("recordDecision", {
        project,
        choice,
        reason,
        supersedes: replaces === "" ? [] : [replaces],
        basedOn: basedOn === "" ? [] : [basedOn],
        workItem: null,
      });
      setChoice("");
      setReason("");
      setReplaces("");
      setBasedOn("");
      if (onDone) {
        onDone(id);
      } else {
        navigate({ name: "decision", project, id });
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className={`${styles.panel} ${styles.form}`}
      onSubmit={submit}
      aria-labelledby="record-title"
    >
      <h2 id="record-title" style={{ fontSize: "var(--t-lg)" }}>
        Record a decision
      </h2>
      <Field label="Decision">
        {(props) => (
          <input
            {...props}
            className={inputClass}
            value={choice}
            onChange={(event) => setChoice(event.target.value)}
            required
          />
        )}
      </Field>
      <Field label="Reason" hint="Every decision records why. It stays with the decision.">
        {(props) => (
          <textarea
            {...props}
            className={inputClass}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
          />
        )}
      </Field>
      <Field
        label="Replaces"
        hint="The old decision stays in the history, linked to this one with the reason."
      >
        {(props) => (
          <select
            {...props}
            className={inputClass}
            value={replaces}
            onChange={(event) => setReplaces(event.target.value)}
          >
            <option value="">Nothing, it's a new decision</option>
            {current.map((decision) => (
              <option key={decision.id} value={decision.id}>
                {decision.choice}
              </option>
            ))}
          </select>
        )}
      </Field>
      {facts.length > 0 || extra !== null ? (
        <Field label="Based on" hint="A fact, with its source, that this decision rests on.">
          {(props) => (
            <select
              {...props}
              className={inputClass}
              value={basedOn}
              onChange={(event) => setBasedOn(event.target.value)}
            >
              <option value="">No fact</option>
              {extra === null ? null : <option value={extra.id}>{extra.label}</option>}
              {facts.map((fact) => (
                <option key={fact.id} value={fact.id}>
                  {fact.text.length > 90 ? `${fact.text.slice(0, 89)}…` : fact.text}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {error ? <Note tone="error">{error}</Note> : null}
      <div className={styles.actions}>
        <Button
          variant="primary"
          type="submit"
          disabled={busy || choice.trim() === "" || reason.trim() === ""}
        >
          Record decision
        </Button>
        {onCancel ? (
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** The decisions list's content. */
export function DecisionsView({
  project,
  decisions,
  facts,
}: {
  project: string;
  decisions: DecisionCard[];
  facts: FactCard[];
}) {
  const current = decisions.filter((decision) => decision.current);
  const replaced = decisions.filter((decision) => !decision.current);
  const row = (decision: DecisionCard) => (
    <li key={decision.id} className={styles.line}>
      <span className={`${styles.lineLabel} ${decision.current ? styles.lineLabelAccent : ""}`}>
        {formatDay(decision.at)}
      </span>
      <span className={styles.lineBody}>
        <span className={styles.lineTitle}>
          <a href={links.decision(project, decision.id)}>{decision.choice}</a>
        </span>
        <span className={styles.lineDetail}>{decision.reason}</span>
      </span>
      <span className={styles.lineMeta}>{byline(decision.author, decision.agent)}</span>
    </li>
  );
  return (
    <div className={styles.columns}>
      <div className={`${styles.stack} ${styles.column}`} style={{ gap: "var(--s-7)" }}>
        <section className={styles.section} aria-labelledby="current-title">
          <h2 id="current-title">Current decisions</h2>
          {current.length === 0 ? (
            <Empty title="No decisions yet">Record the first one, with its reason.</Empty>
          ) : (
            <ul className={styles.lines}>{current.map(row)}</ul>
          )}
        </section>
        {replaced.length > 0 ? (
          <section className={styles.section} aria-labelledby="replaced-title">
            <h2 id="replaced-title">Replaced</h2>
            <p className={styles.muted}>Kept as history, each linked to what replaced it.</p>
            <ul className={styles.lines}>{replaced.map(row)}</ul>
          </section>
        ) : null}
      </div>
      <aside className={styles.aside} aria-label="Record a decision">
        <RecordDecision project={project} decisions={decisions} facts={facts} />
      </aside>
    </div>
  );
}

/** The decisions screen. */
export function Decisions({ project }: { project: string }) {
  const decisions = useApi("decisions", { project });
  const facts = useApi("facts", { project });
  if (decisions.state === "loading" || facts.state === "loading") {
    return <Skeleton lines={6} label="Loading the decisions" />;
  }
  if (decisions.state === "error" || facts.state === "error") {
    const error = decisions.state === "error" ? decisions.error : (facts as { error: Error }).error;
    return (
      <Note tone="error" title="The decisions couldn't be loaded">
        {error.message}
      </Note>
    );
  }
  return <DecisionsView project={project} decisions={decisions.data} facts={facts.data} />;
}

/** One decision's content. */
export function DecisionView({ project, decision }: { project: string; decision: DecisionDetail }) {
  return (
    <div className={styles.columns}>
      <article className={`${styles.stack} ${styles.column}`} style={{ gap: "var(--s-7)" }}>
        <header className={styles.section} style={{ gap: "var(--s-3)" }}>
          <p className={styles.muted}>
            <a href={links.tab(project, "decisions")}>Decisions</a>
            {decision.workItem ? (
              <>
                {" "}
                · <a href={links.tab(project, "work")}>{decision.workItem.title}</a>
              </>
            ) : null}
          </p>
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <h2 style={{ fontSize: "var(--t-2xl)" }}>{decision.choice}</h2>
            {decision.current ? <Tag tone="accent">Current</Tag> : <Tag>Replaced</Tag>}
          </div>
          <p className={styles.lede}>{decision.reason}</p>
          <p className={styles.muted}>
            {byline(decision.author, decision.agent)} · {formatDay(decision.at)}
          </p>
        </header>

        {decision.flags[0] === undefined ? null : (
          <Note title="To check">
            {decision.flags[0].reason} <a href={links.check(project, decision.id)}>Check it</a>
          </Note>
        )}

        {decision.replacedBy.length > 0 ? (
          <Note title="This decision was replaced">
            {decision.replacedBy.map((newer) => (
              <span key={newer.id} style={{ display: "block" }}>
                <a href={links.decision(project, newer.id)}>{newer.choice}</a> (
                {formatDay(newer.at)}): {newer.reason}
              </span>
            ))}
          </Note>
        ) : null}

        <section className={styles.section} aria-labelledby="facts-title">
          <h2 id="facts-title">Based on</h2>
          {decision.basedOn.length === 0 ? (
            <p className={styles.muted}>No facts are linked to this decision.</p>
          ) : (
            <ul className={chainStyles.facts}>
              {decision.basedOn.map((fact) => (
                <Fact key={fact.id} fact={fact} />
              ))}
            </ul>
          )}
        </section>

        {decision.chain.length > 1 ? (
          <section className={styles.section} aria-labelledby="history-title">
            <h2 id="history-title">How we got here</h2>
            <Chain
              project={project}
              // The facts behind this decision are listed above, so the chain shows only the earlier ones.
              chain={decision.chain.map((step, index) =>
                index === 0 ? { ...step, basedOn: [] } : step,
              )}
              label="Decision history"
            />
          </section>
        ) : null}
      </article>
      <aside className={styles.aside} aria-label="Replaces">
        <section className={styles.panel} aria-labelledby="replaces-title">
          <h2 id="replaces-title" style={{ fontSize: "var(--t-lg)" }}>
            Replaces
          </h2>
          {decision.replaces.length === 0 ? (
            <p className={styles.muted}>Nothing. This was a new decision.</p>
          ) : (
            <ul className={styles.list}>
              {decision.replaces.map((old) => (
                <li key={old.id} style={{ display: "grid", gap: 4 }}>
                  <a href={links.decision(project, old.id)}>{old.choice}</a>
                  <span className={styles.muted}>
                    {old.author.name} · {formatDay(old.at)}
                  </span>
                  <span className={styles.muted}>Why it changed: {decision.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </aside>
    </div>
  );
}

/** One decision's screen. */
export function Decision({ project, id }: { project: string; id: string }) {
  const decision = useApi("decision", { project, id });
  if (decision.state === "loading") {
    return <Skeleton lines={6} label="Loading the decision" />;
  }
  if (decision.state === "error") {
    return (
      <Note tone="error" title="The decision couldn't be loaded">
        {decision.error.message}
      </Note>
    );
  }
  return <DecisionView project={project} decision={decision.data} />;
}
