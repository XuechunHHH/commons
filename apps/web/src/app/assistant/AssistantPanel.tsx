// The built-in assistant on the agent screen (LLD-09): its setup text, the
// disabled state with no key, and the box that starts a turn. The turn runs
// in the worker and shows in the same live view as any other agent.

import { type FormEvent, type ReactNode, useState } from "react";
import { MAX_PROMPT_LENGTH, modelOf, PROVIDER_INFO } from "../../shared/assistant";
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
 * The setup text the hackathon rules ask for: the providers, the models, and
 * where the key is entered.
 */
export function AssistantSetup() {
  const { anthropic, openai } = PROVIDER_INFO;
  return (
    <p className={styles.setup}>
      The assistant uses your own key from {anthropic.label} or {openai.label}. With{" "}
      {anthropic.label} it calls the {anthropic.api} with <code>{anthropic.defaultModel}</code> (
      {anthropic.defaultModelName}); with {openai.label}, the {openai.api} with{" "}
      <code>{openai.defaultModel}</code> ({openai.defaultModelName}). You can pick another model.
      Enter the key in Settings, under Assistant: one key works for every project in this browser.
      It stays in this browser, encrypted. When you ask, your request and the project data the
      assistant reads, including your private facts, go to that provider under its terms, and
      nowhere else. It asks you before it records a fact for the whole project or replaces a
      decision, and, once it has read your private facts, before anything else it would share.
    </p>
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
  } else if (!settings.data.hasKey || settings.data.provider === null) {
    body = (
      <Note title="The assistant is off">
        <p className={styles.noteText}>
          It needs an API key, which you add in Settings. Everything else in Commons works without
          one.
        </p>
        <ButtonLink size="small" href={links.tab(project, "settings")}>
          Add a key in Settings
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
      <AssistantSetup />
      {body}
    </section>
  );
}
