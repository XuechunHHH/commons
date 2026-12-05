// The assistant's settings: the provider, the model, and the key. The key is
// sent once to the worker, which stores it encrypted in IndexedDB under a
// Web Crypto key that scripts can't export. It never comes back to the page.

import { type FormEvent, useState } from "react";
import {
  ASSISTANT_PROVIDERS,
  type AssistantProvider,
  MAX_MODEL_ID_LENGTH,
  MODEL_ID_PATTERN,
  modelOf,
  PROVIDER_INFO,
} from "../../shared/assistant";
import { useApi, useClient } from "../api";
import { Button, Field, inputClass, Note, Skeleton } from "../ui/ui";
import { AssistantSetup } from "./AssistantPanel";
import styles from "./assistant.module.css";

/** The settings form for the built-in assistant. */
export function AssistantSettings() {
  const client = useClient();
  const settings = useApi("assistant", {});
  const [picked, setPicked] = useState<AssistantProvider | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [key, setKey] = useState("");
  // What the last save or removal did: a status line, or an error on the key field.
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  if (settings.state === "loading") {
    return <Skeleton lines={2} label="Loading the assistant settings" />;
  }
  if (settings.state === "error") {
    return (
      <Note tone="error" title="The assistant settings couldn't be read">
        {settings.error.message}
      </Note>
    );
  }
  const saved = settings.data;
  const provider = picked ?? saved.provider ?? "anthropic";
  const info = PROVIDER_INFO[provider];
  const sameProvider = saved.hasKey && saved.provider === provider;
  const modelText = model ?? (saved.provider === provider ? (saved.model ?? "") : "");
  const modelValid = modelText.trim() === "" || MODEL_ID_PATTERN.test(modelText.trim());
  const canSave = modelValid && (key.trim() !== "" || sameProvider);
  const failed = (error: unknown) =>
    setMessage({ text: error instanceof Error ? error.message : String(error), error: true });
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const next = await client.call("saveAssistant", {
        provider,
        key,
        model: modelText.trim() === "" ? null : modelText.trim(),
      });
      setKey("");
      setModel(null);
      setPicked(null);
      setMessage({
        text: `Saved. The assistant uses ${PROVIDER_INFO[provider].label} ${modelOf(provider, next.model)}.`,
        error: false,
      });
      settings.reload();
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className={styles.form} onSubmit={save} aria-label="Assistant settings">
      <AssistantSetup />
      {saved.hasKey && saved.provider !== null ? (
        <Note
          title={`Your ${PROVIDER_INFO[saved.provider].label} key is saved, using ${modelOf(saved.provider, saved.model)}`}
        >
          <Button
            size="small"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await client.call("clearAssistant", {});
                setMessage({
                  text: "Removed. The assistant is off until you add a key.",
                  error: false,
                });
                settings.reload();
              } catch (error) {
                failed(error);
              } finally {
                setBusy(false);
              }
            }}
          >
            Remove the key
          </Button>
        </Note>
      ) : (
        <Note title="No key saved">The assistant is off until you add one.</Note>
      )}
      <div className={styles.fields}>
        <div className={styles.provider}>
          <Field label="Provider">
            {(props) => (
              <select
                {...props}
                className={inputClass}
                value={provider}
                onChange={(event) => {
                  setPicked(event.target.value as AssistantProvider);
                  setModel(null);
                }}
              >
                {ASSISTANT_PROVIDERS.map((name) => (
                  <option key={name} value={name}>
                    {PROVIDER_INFO[name].label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <div className={styles.grow}>
          <Field
            label="Model"
            hint={`Leave it empty for ${info.defaultModel}.`}
            error={
              modelValid ? null : "Use the model id the provider lists, such as claude-sonnet-5-5."
            }
          >
            {(props) => (
              <input
                {...props}
                className={inputClass}
                value={modelText}
                onChange={(event) => setModel(event.target.value)}
                placeholder={info.defaultModel}
                autoComplete="off"
                spellCheck={false}
                maxLength={MAX_MODEL_ID_LENGTH}
              />
            )}
          </Field>
        </div>
      </div>
      <div className={styles.fields}>
        <div className={styles.grow}>
          <Field
            label={`${info.label} API key`}
            hint={
              sameProvider
                ? "Leave it empty to keep the saved key."
                : `Sent only to ${info.origin}.`
            }
            error={message?.error === true ? message.text : null}
          >
            {(props) => (
              <input
                {...props}
                className={inputClass}
                type="password"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                // A key isn't a password to remember: this keeps browsers from offering to save it.
                autoComplete="new-password"
                spellCheck={false}
              />
            )}
          </Field>
        </div>
        <Button type="submit" className={styles.fieldAction} disabled={!canSave || busy}>
          Save
        </Button>
      </div>
      <p className={styles.status} role="status">
        {message?.error === false ? message.text : null}
      </p>
    </form>
  );
}
