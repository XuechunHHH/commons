// A decision chain, newest first: each decision, the one it replaced, its
// reason, and the facts it was based on with their sources.

import type { ChainStep, FactCard } from "../../shared/protocol";
import { links } from "../router";
import { byline, formatDay } from "../ui/format";
import { Sources, Tag } from "../ui/ui";
import styles from "./chain.module.css";

/** One fact with its sources. */
export function Fact({ fact }: { fact: FactCard }) {
  return (
    <li className={styles.fact}>
      <span className={styles.factText}>{fact.text}</span>
      <span className={styles.factMeta}>
        {fact.estimate ? <Tag tone="outline">Estimate</Tag> : null}
        <span>
          {byline(fact.author, fact.agent)} · {formatDay(fact.at)}
        </span>
      </span>
      <Sources sources={fact.sources} />
    </li>
  );
}

/** The chain. */
export function Chain({
  project,
  chain,
  label,
}: {
  project: string;
  chain: ChainStep[];
  label: string;
}) {
  return (
    <ol className={styles.chain} aria-label={label}>
      {chain.map((step, index) => {
        const newer = chain[index - 1];
        return (
          <li
            key={step.id}
            className={`${styles.step} ${step.current ? styles.current : ""}`}
            style={{ animationDelay: `${index * 60}ms` }}
          >
            <div className={styles.stepHead}>
              <a className={styles.choice} href={links.decision(project, step.id)}>
                {step.choice}
              </a>
              {step.current ? (
                <Tag tone="accent">Current</Tag>
              ) : newer ? (
                <Tag>Replaced {formatDay(newer.at)}</Tag>
              ) : (
                <Tag>Replaced</Tag>
              )}
            </div>
            <p className={styles.reason}>{step.reason}</p>
            <p className={styles.meta}>
              {byline(step.author, step.agent)} · {formatDay(step.at)}
            </p>
            {step.basedOn.length > 0 ? (
              <ul className={styles.facts} aria-label={`Facts behind "${step.choice}"`}>
                {step.basedOn.map((fact) => (
                  <Fact key={fact.id} fact={fact} />
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
