// The built-in assistant on the agent screen (LLD-09): its setup text, the
// disabled state with no key, and the box that starts a turn. The turn runs
// in the worker and shows in the same live view as any other agent.

import { type FormEvent, type ReactNode, useState } from "react";
import {
  ASSISTANT_PROVIDERS,
  type AssistantProvider,
  assistantOn,
  DEEPSEEK_PRIVACY_URL,
  MAX_PROMPT_LENGTH,
  modelOf,
  OLLAMA_ORIGINS_VAR,
  PROVIDER_INFO,
} from "../../shared/assistant";
import type { SessionSource } from "../agent/session";
import { useApi, useClient } from "../api";
import { links } from "../router";
import { Button, ButtonLink, Field, inputClass, Note, Skeleton } from "../ui/ui";
import styles from "./assistant.module.css";
import { assistantSession } from "./source";

/** What the share digest says for the assistant, whose writes are already in the project. */
export const SHARE_NOTE =
  "Everything it recorded is already in this project on this device. Facts stay private to you unless it recorded them for the project.";

/**
 * The setup text the hackathon rules ask for: the providers, the models,
 * where the key is entered, and what data goes where.
 */
export function AssistantSetup({ where = false }: { where?: boolean }) {
  return (
    <div className={styles.setup}>
      <p>Use your own key, or a free model through {PROVIDER_INFO.ollama.label}.</p>
      <p>Your key stays in this browser, encrypted.</p>
      {where ? (
        <p>Enter the key in Settings, under Assistant. One key works for every project.</p>
      ) : null}
      <table className={styles.providers}>
        <caption className="visually-hidden">
          Providers, their default models, and where data goes
        </caption>
        <thead>
          <tr>
            <th scope="col">Provider</th>
            <th scope="col">Default model</th>
            <th scope="col">Where data goes</th>
          </tr>
        </thead>
        <tbody>
          {ASSISTANT_PROVIDERS.map((name) => (
            <ProviderRow key={name} provider={name} />
          ))}
        </tbody>
      </table>
      <p>What it reads, private facts included, goes to that provider.</p>
      <p>It asks before sharing a fact or replacing a decision.</p>
    </div>
  );
}

/** One provider: its default model, and where your request and the project data it reads go. */
function ProviderRow({ provider }: { provider: AssistantProvider }) {
  const info = PROVIDER_INFO[provider];
  return (
    <tr>
      <th scope="row">{info.label}</th>
      <td>
        <code>{info.defaultModel}</code>
        <span className={styles.providerHint}>{info.defaultModelName}</span>
      </td>
      <td>
        {provider === "deepseek" ? (
          <>
            {info.label}, stored in China, per its{" "}
            <a href={DEEPSEEK_PRIVACY_URL} target="_blank" rel="noreferrer">
              privacy policy
            </a>
          </>
        ) : provider === "ollama" ? (
          <>
            This computer
            <span className={styles.providerHint}>
              Start it with this site in <code>{OLLAMA_ORIGINS_VAR}</code>. A cloud model sends data
              to {info.label}.
            </span>
          </>
        ) : (
          `${info.label}, under its terms`
        )}
      </td>
    </tr>
  );
}

/** The assistant's panel on the agent screen. */
export function AssistantPanel({
  project,
  running,
  onStart,
}: {
  project: string;
  running: boolean;
  onStart: (source: SessionSource) => void;
}) {
  const client = useClient();
  const settings = useApi("assistant", {});
  const [prompt, setPrompt] = useState("");
  let body: ReactNode;
  if (settings.state === "loading") {
    body = <Skeleton lines={2} label="Loading the assistant settings" />;
  } else if (settings.state === "error") {
    body = (
      <Note tone="error" title="The assistant settings couldn't be read">
        {settings.error.message}
      </Note>
    );
  } else if (!assistantOn(settings.data)) {
    body = (
      <Note title="The assistant is off">
        <p className={styles.noteText}>
          It needs an API key, or Ollama on this computer, which you set up in Settings. Everything
          else in Commons works without one.
        </p>
        <ButtonLink size="small" href={links.tab(project, "settings")}>
          Set it up in Settings
        </ButtonLink>
      </Note>
    );
  } else {
    const provider = settings.data.provider;
    const model = modelOf(provider, settings.data.model);
    const submit = (event: FormEvent) => {
      event.preventDefault();
      const text = prompt.trim();
      if (text === "" || running) {
        return;
      }
      onStart(assistantSession({ client, project, prompt: text, provider, model }));
    };
    body = (
      <form className={styles.form} onSubmit={submit} aria-label="Assistant request">
        <Field
          label="Your request"
          hint={`Uses ${PROVIDER_INFO[provider].label} ${model}. It can read this project and record facts, decisions, claims, and handoffs.`}
        >
          {(props) => (
            <textarea
              {...props}
              className={`${inputClass} ${styles.prompt}`}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              maxLength={MAX_PROMPT_LENGTH}
              rows={3}
              placeholder="What's still open on webhook retries, and who has it?"
            />
          )}
        </Field>
        <div className={styles.actions}>
          <Button type="submit" variant="primary" disabled={prompt.trim() === "" || running}>
            {running ? "Working" : "Ask"}
          </Button>
        </div>
      </form>
    );
  }
  return (
    <section className={styles.panel} aria-labelledby="assistant-panel-title">
      <h2 id="assistant-panel-title" className={styles.title}>
        Built-in assistant
      </h2>
      {body}
      <details className={styles.how}>
        <summary className={styles.howSummary}>How the assistant works</summary>
        <AssistantSetup where />
      </details>
    </section>
  );
}
