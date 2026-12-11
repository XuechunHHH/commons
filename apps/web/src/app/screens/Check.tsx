// Context integrity (LLD-14): the Brief's "To check" card, and one flagged
// decision's view. The view puts the why chain, with only the weak hop
// marked, next to what the decision used and the source now, and offers two
// actions: make a new decision, or say it still holds.

import { BRIEF_CHECK_FLAGS, CHECK_TAGS } from "@commons/core/tools";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type {
  CheckFlagView,
  CheckView,
  DecisionCard,
  DecisionDetail,
  FactCard,
} from "../../shared/protocol";
import { useApi, useClient } from "../api";
import { links, navigate } from "../router";
import { byline, formatDay } from "../ui/format";
import { Button, Field, inputClass, isSafeLink, Note, Skeleton, Tag } from "../ui/ui";
import styles from "./check.module.css";
import { RecordDecision } from "./Decisions";
import screens from "./screens.module.css";

/** The flags grouped by decision, in the order `check` returned them: the first flag leads. */
export function flaggedDecisions(flags: CheckFlagView[]): CheckFlagView[][] {
  const groups = new Map<string, CheckFlagView[]>();
  for (const flag of flags) {
    groups.set(flag.decision.id, [...(groups.get(flag.decision.id) ?? []), flag]);
  }
  return [...groups.values()];
}

/** "Rests on GitHub #9" as it reads after the decision's title: "rests on GitHub #9". */
export function lowerFirst(sentence: string): string {
  return sentence.charAt(0).toLowerCase() + sentence.slice(1);
}

/**
 * The date of what caused a flag, so a row never reads as if the decision's
 * agent did something that day: "changed Dec 10", or "decided Dec 9" for a
 * flag about the decision itself.
 */
export function causeDate(flag: CheckFlagView): string {
  const changed = flag.evidence?.changedAt ?? null;
  if (changed !== null && (flag.kind === "changed" || flag.kind === "contradicted")) {
    return `${flag.kind} ${formatDay(changed)}`;
  }
  return `decided ${formatDay(flag.decision.at)}`;
}

/** The sentence of the card's clean state. */
export function holdsLine(decisions: number): string {
  return decisions === 1
    ? "The one decision holds. Checked just now."
    : `All ${decisions} decisions hold. Checked just now.`;
}

/** The Brief's "To check" card: a count and at most three rows, or one grey line. */
export function ToCheckCard({ project, toCheck }: { project: string; toCheck: CheckView }) {
  if (toCheck.decisions === 0) {
    return null;
  }
  const flagged = flaggedDecisions(toCheck.flags);
  if (flagged.length === 0) {
    return (
      <section aria-label="To check">
        <p className={styles.holds}>{holdsLine(toCheck.decisions)}</p>
      </section>
    );
  }
  return (
    <section className={styles.card} aria-label={`To check: ${flagged.length}`}>
      <h2 className={styles.cardTitle}>
        To check <span className={styles.count}>{flagged.length}</span>
      </h2>
      <ul className={styles.rows}>
        {flagged.slice(0, BRIEF_CHECK_FLAGS).map(([flag]) => {
          const lead = flag as CheckFlagView;
          return (
            <li key={lead.decision.id} className={styles.row}>
              <span className={styles.dot} aria-hidden="true" />
              <span className={styles.rowBody}>
                <span className={styles.rowSentence}>
                  <a className={styles.rowLink} href={links.check(project, lead.decision.id)}>
                    "{lead.decision.choice}"
                  </a>{" "}
                  {lowerFirst(lead.reason)}
                </span>
                <span className={styles.rowMeta}>
                  Decided by {byline(lead.decision.author, lead.decision.agent)} · {causeDate(lead)}
                </span>
              </span>
              <span className={styles.rowTag}>
                <Tag tone="accent">{CHECK_TAGS[lead.kind]}</Tag>
              </span>
            </li>
          );
        })}
      </ul>
      {flagged.length > BRIEF_CHECK_FLAGS ? (
        <p className={screens.muted}>{flagged.length - BRIEF_CHECK_FLAGS} more to check.</p>
      ) : null}
    </section>
  );
}

/** How an imported item's reference reads: "GitHub #9", or "Notion" for a row. */
export function itemName(ref: string): string {
  const [system = "", rest = ""] = ref.split(/:(.*)/s);
  const name = system === "github" ? "GitHub" : system === "notion" ? "Notion" : system;
  const number = rest.match(/#(\d+)$/)?.[1];
  return number === undefined ? name : `${name} #${number}`;
}

// Which hop of the chain is weak: the evidence the flag names, or the
// decision itself when the flag names none.
function weakId(flag: CheckFlagView): string {
  return flag.evidence?.id ?? flag.decision.id;
}

function Hop({
  title,
  meta,
  href,
  tag,
  decision,
}: {
  title: string;
  meta: string;
  href?: string;
  tag: string | null;
  decision?: boolean;
}) {
  return (
    <li
      className={`${styles.hop} ${decision ? styles.hopDecision : ""} ${tag === null ? "" : styles.weak}`}
    >
      <span className={styles.hopTitle}>
        {href === undefined ? title : <a href={href}>{title}</a>}
      </span>
      <span className={styles.hopMeta}>
        {tag === null ? null : <Tag tone="accent">{tag}</Tag>}
        <span>{meta}</span>
      </span>
    </li>
  );
}

/** The why chain as one vertical list: each decision, then what it rests on. */
export function WhyList({
  project,
  decision,
  flag,
}: {
  project: string;
  decision: DecisionDetail;
  flag: CheckFlagView;
}) {
  const weak = weakId(flag);
  const tag = CHECK_TAGS[flag.kind];
  return (
    <ol className={styles.why} aria-label="Why chain">
      {decision.chain.flatMap((step) => [
        <Hop
          key={step.id}
          decision
          title={step.choice}
          href={links.decision(project, step.id)}
          meta={`${step.current ? "Current" : "Replaced"} · ${byline(step.author, step.agent)} · ${formatDay(step.at)}`}
          tag={step.id === weak ? tag : null}
        />,
        ...step.basedOn.map((fact) => (
          <Hop
            key={`${step.id}-${fact.id}`}
            title={fact.text}
            meta={`Fact · ${byline(fact.author, fact.agent)}`}
            tag={step.current && fact.id === weak ? tag : null}
          />
        )),
        ...step.items.map((item) => (
          <Hop
            key={`${step.id}-${item.id}`}
            title={item.title}
            meta={itemName(item.ref)}
            tag={step.current && item.id === weak ? tag : null}
          />
        )),
      ])}
    </ol>
  );
}

function Compare({ flag }: { flag: CheckFlagView }) {
  const evidence = flag.evidence;
  if (evidence === null || (evidence.used === null && evidence.now === null)) {
    return null;
  }
  return (
    <div className={styles.compare}>
      <p className={styles.label}>{evidence.label}</p>
      <div className={styles.side}>
        <h3 className={styles.sideTitle}>What the decision used</h3>
        {evidence.used === null ? (
          <p className={screens.muted}>Not recorded.</p>
        ) : (
          <blockquote className={styles.text}>{evidence.used}</blockquote>
        )}
      </div>
      <div className={styles.side}>
        <h3 className={styles.sideTitle}>The source now</h3>
        {evidence.now === null ? (
          <p className={screens.muted}>Removed.</p>
        ) : (
          <blockquote className={`${styles.text} ${styles.now}`}>{evidence.now}</blockquote>
        )}
      </div>
      <p className={screens.muted}>
        {evidence.changedAt === null ? null : <>Changed {formatDay(evidence.changedAt)}. </>}
        {evidence.url !== null && isSafeLink(evidence.url) ? (
          <a href={evidence.url} target="_blank" rel="noopener noreferrer">
            Open the source
          </a>
        ) : null}
      </p>
    </div>
  );
}

// Moves focus into a form that just opened, to its first field.
function useFocusFirst<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("input, textarea, select")?.focus();
  }, []);
  return ref;
}

function StillHolds({
  project,
  decision,
  onCancel,
}: {
  project: string;
  decision: string;
  onCancel: () => void;
}) {
  const client = useClient();
  const ref = useFocusFirst<HTMLFormElement>();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.call("reaffirmDecision", { project, decision, reason });
      navigate({ name: "project", project, tab: "brief" });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  };
  return (
    <form
      ref={ref}
      className={`${screens.form} ${styles.embedded}`}
      onSubmit={submit}
      aria-label="Still holds"
    >
      <Field label="Why it still holds" hint="One line. It stays with the decision.">
        {(props) => (
          <input
            {...props}
            className={inputClass}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
          />
        )}
      </Field>
      {error ? <Note tone="error">{error}</Note> : null}
      <div className={screens.actions}>
        <Button variant="primary" type="submit" disabled={busy || reason.trim() === ""}>
          Save
        </Button>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function NewDecision({
  project,
  flag,
  decisions,
  facts,
  onCancel,
}: {
  project: string;
  flag: CheckFlagView;
  decisions: DecisionCard[];
  facts: FactCard[];
  onCancel: () => void;
}) {
  const ref = useFocusFirst<HTMLDivElement>();
  return (
    <div ref={ref} className={styles.embedded}>
      <RecordDecision
        project={project}
        decisions={decisions}
        facts={facts}
        draft={{
          replaces: flag.decision.id,
          basedOn:
            flag.evidence === null ? null : { id: flag.evidence.id, label: flag.evidence.label },
        }}
        onDone={() => navigate({ name: "project", project, tab: "brief" })}
        onCancel={onCancel}
      />
    </div>
  );
}

/** One flagged decision's content. */
export function CheckDecisionView({
  project,
  decision,
  decisions,
  facts,
}: {
  project: string;
  decision: DecisionDetail;
  decisions: DecisionCard[];
  facts: FactCard[];
}) {
  const [action, setAction] = useState<"none" | "decide" | "holds">("none");
  const [flag, ...more] = decision.flags;
  return (
    <article className={styles.view}>
      <header className={screens.section} style={{ gap: "var(--s-3)" }}>
        <p className={screens.muted}>
          <a href={links.tab(project, "brief")}>Brief</a> · To check
        </p>
        <h2 style={{ fontSize: "var(--t-2xl)" }}>{decision.choice}</h2>
        <p className={screens.muted}>
          Decided by {byline(decision.author, decision.agent)} on {formatDay(decision.at)}.
        </p>
      </header>
      {flag === undefined ? (
        <Note title="This decision holds">
          Nothing it rests on changed. <a href={links.decision(project, decision.id)}>Open it</a>
        </Note>
      ) : (
        <div className={styles.split}>
          <section className={styles.card} aria-labelledby="check-card-title">
            <div className={styles.cardHead}>
              <Tag tone="accent">{CHECK_TAGS[flag.kind]}</Tag>
            </div>
            <h3 id="check-card-title" className={styles.reason}>
              {flag.reason}
            </h3>
            {more.map((other) => (
              <p key={other.kind} className={screens.muted}>
                Also {CHECK_TAGS[other.kind].toLowerCase()}. {other.reason}
              </p>
            ))}
            <Compare flag={flag} />
            {action === "none" ? (
              <div className={screens.actions}>
                <Button variant="primary" onClick={() => setAction("decide")}>
                  Make a new decision
                </Button>
                <Button onClick={() => setAction("holds")}>Still holds</Button>
              </div>
            ) : action === "decide" ? (
              <NewDecision
                project={project}
                flag={flag}
                decisions={decisions}
                facts={facts}
                onCancel={() => setAction("none")}
              />
            ) : (
              <StillHolds
                project={project}
                decision={decision.id}
                onCancel={() => setAction("none")}
              />
            )}
          </section>
          <section className={styles.chain} aria-labelledby="why-title">
            <h3 id="why-title" className={styles.chainTitle}>
              Why
            </h3>
            <WhyList project={project} decision={decision} flag={flag} />
          </section>
        </div>
      )}
    </article>
  );
}

/** One flagged decision's screen. */
export function Check({ project, id }: { project: string; id: string }) {
  const decision = useApi("decision", { project, id });
  const decisions = useApi("decisions", { project });
  const facts = useApi("facts", { project });
  const loads = [decision, decisions, facts];
  const failed = loads.find((load) => load.state === "error");
  if (failed?.state === "error") {
    return (
      <Note tone="error" title="The decision couldn't be checked">
        {failed.error.message}
      </Note>
    );
  }
  if (decision.state !== "ready" || decisions.state !== "ready" || facts.state !== "ready") {
    return <Skeleton lines={6} label="Checking the decision" />;
  }
  return (
    <CheckDecisionView
      project={project}
      decision={decision.data}
      decisions={decisions.data}
      facts={facts.data}
    />
  );
}
