// "Ask the project": a question, then the decision chain that answers it,
// with dates, authors, reasons, and sources. Search runs in this browser.

import { type FormEvent, useId, useRef, useState } from "react";
import type { AskResult } from "../../shared/protocol";
import { useClient, useHello } from "../api";
import { SourceMark } from "../ui/SourceMark";
import { Button, isSafeLink, Note, Skeleton } from "../ui/ui";
import styles from "./ask.module.css";
import { Chain, Fact } from "./Chain";
import chainStyles from "./chain.module.css";

/** The answer's text about how it was found, with the measured time. */
export function howFound(result: AskResult): string {
  const total = (result.timings.embedMs ?? 0) + result.timings.searchMs + result.timings.traverseMs;
  return result.mode === "vector"
    ? `Found by meaning with an embedding model running in this browser, then a graph traversal, in ${total} ms.`
    : `Matched by keywords, then a graph traversal, in ${total} ms.`;
}

/** Why an answer matched keywords, such as the model still loading, above the answer. */
function ModeNote({ result }: { result: AskResult }) {
  return result.mode === "keyword" && result.modeNote !== null ? (
    <p className={styles.modeNote}>{result.modeNote}</p>
  ) : null;
}

/** An answer. */
export function Answer({ project, result }: { project: string; result: AskResult }) {
  if (result.chain.length === 0 && result.facts.length === 0 && result.items.length === 0) {
    return (
      <div className={styles.answer}>
        <ModeNote result={result} />
        <p>Nothing in this project matches that yet.</p>
        <p className={styles.how}>{howFound(result)}</p>
      </div>
    );
  }
  return (
    <div className={styles.answer}>
      <ModeNote result={result} />
      {result.chain.length > 0 ? (
        <Chain project={project} chain={result.chain} label="Decision chain" />
      ) : null}
      {result.facts.length > 0 ? (
        <section aria-label="Related facts" style={{ display: "grid", gap: 8 }}>
          <h2 style={{ fontSize: "var(--t-lg)" }}>Related facts</h2>
          <ul className={chainStyles.facts}>
            {result.facts.map((fact) => (
              <Fact key={fact.id} fact={fact} />
            ))}
          </ul>
        </section>
      ) : null}
      {result.items.length > 0 ? (
        <section aria-label="From your sources" style={{ display: "grid", gap: 8 }}>
          <h2 style={{ fontSize: "var(--t-lg)" }}>From your sources</h2>
          <ul className={chainStyles.facts}>
            {result.items.map((item) => (
              <li key={item.id}>
                <SourceMark origin={item.origin} type={item.itemType} />{" "}
                {item.url !== null && isSafeLink(item.url) ? (
                  <a href={item.url} target="_blank" rel="noopener noreferrer">
                    {item.title}
                  </a>
                ) : (
                  <span>{item.title}</span>
                )}{" "}
                <span>({item.status})</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p className={styles.how}>{howFound(result)}</p>
    </div>
  );
}

/** The ask box. */
export function AskBox({ project, suggestions }: { project: string; suggestions: string[] }) {
  const client = useClient();
  const hello = useHello();
  const id = useId();
  // Only the latest question's answer is shown, even if an older one arrives later.
  const latest = useRef(0);
  const [question, setQuestion] = useState("");
  const [state, setState] = useState<
    | { state: "idle" }
    | { state: "asking" }
    | { state: "done"; result: AskResult }
    | { state: "error"; message: string }
  >({ state: "idle" });
  const ask = async (text: string) => {
    if (text.trim() === "") {
      return;
    }
    const asked = ++latest.current;
    setState({ state: "asking" });
    try {
      // The exact-match answer comes at once. While the model loads, ask
      // again with `wait`, which answers by meaning once the model is ready,
      // or by keywords with a note after the worker's time limit.
      const exact = await client.call("ask", { project, question: text });
      if (asked !== latest.current) {
        return;
      }
      setState({ state: "done", result: exact });
      if (!exact.semanticPending) {
        return;
      }
      const result = await client.call("ask", { project, question: text, wait: true });
      if (asked === latest.current) {
        setState({ state: "done", result });
      }
    } catch (error) {
      if (asked === latest.current) {
        setState((current) =>
          // A failed semantic pass keeps the exact-match answer already shown.
          current.state === "done"
            ? current
            : {
                state: "error",
                message: error instanceof Error ? error.message : String(error),
              },
        );
      }
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void ask(question);
  };
  return (
    <section className={styles.ask} aria-labelledby={id}>
      <label id={id} htmlFor={`${id}-q`} className={styles.label}>
        Ask the project
      </label>
      <form className={styles.form} onSubmit={submit}>
        <input
          id={`${id}-q`}
          className={styles.input}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Why did we…"
          autoComplete="off"
          maxLength={hello?.limits.question}
        />
        <Button variant="primary" type="submit" disabled={question.trim() === ""}>
          Ask
        </Button>
      </form>
      {state.state === "idle" && suggestions.length > 0 ? (
        <div className={styles.suggestions}>
          {suggestions.map((text) => (
            <button
              key={text}
              type="button"
              className={styles.suggestion}
              onClick={() => {
                setQuestion(text);
                void ask(text);
              }}
            >
              {text}
            </button>
          ))}
        </div>
      ) : null}
      {/* Always rendered, so screen readers announce the answer when it fills in. */}
      <div aria-live="polite" aria-busy={state.state === "asking"}>
        {state.state === "asking" ? <Skeleton lines={3} label="Searching the project" /> : null}
        {state.state === "error" ? <Note tone="error">{state.message}</Note> : null}
        {state.state === "done" ? <Answer project={project} result={state.result} /> : null}
      </div>
    </section>
  );
}
