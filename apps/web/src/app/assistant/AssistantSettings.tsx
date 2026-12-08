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
  ollamaOriginsSetting,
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
  const needsKey = info.needsKey;
  const modelText = model ?? (saved.provider === provider ? (saved.model ?? "") : "");
  const modelValid = modelText.trim() === "" || MODEL_ID_PATTERN.test(modelText.trim());
  const canSave = modelValid && (!needsKey || key.trim() !== "" || sameProvider);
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
      {saved.provider !== null && (saved.hasKey || !PROVIDER_INFO[saved.provider].needsKey) ? (
        <Note
          title={
            PROVIDER_INFO[saved.provider].needsKey
              ? `Your ${PROVIDER_INFO[saved.provider].label} key is saved, using ${modelOf(saved.provider, saved.model)}`
              : `The assistant uses ${PROVIDER_INFO[saved.provider].label} on this computer, with ${modelOf(saved.provider, saved.model)}`
          }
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
            {PROVIDER_INFO[saved.provider].needsKey ? "Remove the key" : "Turn it off"}
          </Button>
        </Note>
      ) : (
        <Note title="No provider set">
          The assistant is off until you add a key or pick Ollama.
        </Note>
      )}
      <div className={styles.fields}>
        <div className={styles.provider}>
          <Field
            label="Provider"
            hint="Other OpenAI-compatible servers can't be added: the site's security policy lets the assistant reach only these four."
          >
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
                list={provider === "ollama" ? OLLAMA_LIST : undefined}
                autoComplete="off"
                spellCheck={false}
                maxLength={MAX_MODEL_ID_LENGTH}
              />
            )}
          </Field>
        </div>
      </div>
      {provider === "ollama" ? <OllamaModels /> : null}
      <div className={styles.fields}>
        {needsKey ? (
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
        ) : (
          <p
            className={`${styles.grow} ${styles.status}`}
            role={message?.error ? "alert" : undefined}
          >
            {message?.error === true ? message.text : `${info.label} takes no key.`}
          </p>
        )}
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

/** The id of the list of Ollama's models that the model field offers. */
const OLLAMA_LIST = "ollama-models";

/**
 * What Ollama on this computer has: how to let it answer this site, and the
 * models it can use. A model that can't call tools is named but not offered,
 * because the assistant works only through tools.
 */
function OllamaModels() {
  const found = useApi("ollamaModels", {});
  const setting = ollamaOriginsSetting(window.location.origin);
  const start = (
    <p className={styles.noteText}>
      Ollama answers a website only when it allows the site&apos;s address. Start it with{" "}
      <code>{setting}</code>, for example <code>{setting} ollama serve</code>, or on a Mac run{" "}
      <code>launchctl setenv OLLAMA_ORIGINS {window.location.origin}</code> and restart the Ollama
      app. Your browser may ask whether this site may reach this computer.
    </p>
  );
  if (found.state === "loading") {
    return <Skeleton lines={1} label="Looking for Ollama" />;
  }
  if (found.state === "error") {
    // Ollama answered, but not with what it should: its address and origins are fine.
    return (
      <Note tone="error" title="Ollama answered with an error">
        <p className={styles.noteText}>{found.error.message}</p>
        <Button size="small" onClick={found.reload}>
          Check again
        </Button>
      </Note>
    );
  }
  if (!found.data.reachable) {
    return (
      <Note tone="error" title={`Ollama isn't answering at ${PROVIDER_INFO.ollama.origin}`}>
        {start}
        <Button size="small" onClick={found.reload}>
          Check again
        </Button>
      </Note>
    );
  }
  const usable = found.data.models.filter((model) => model.tools).map((model) => model.name);
  const other = found.data.models.filter((model) => !model.tools).map((model) => model.name);
  const cloud = found.data.models
    .filter((model) => model.tools && model.cloud)
    .map((model) => model.name);
  return (
    <Note
      title={
        usable.length === 0
          ? "Ollama is running, but none of its models can call tools"
          : `Ollama is running, with ${usable.length} ${usable.length === 1 ? "model" : "models"} that can call tools`
      }
    >
      <p className={styles.noteText}>
        {usable.length === 0
          ? `Pull one that can, such as "ollama pull ${PROVIDER_INFO.ollama.defaultModel}".`
          : `Pick one in the model field: ${usable.join(", ")}.`}
        {other.length === 0
          ? null
          : ` The assistant works through tools, so these can't be used: ${other.join(", ")}.`}
        {cloud.length === 0
          ? null
          : ` These run on Ollama's cloud, not this computer, so your request and the project data the assistant reads go to Ollama under its terms: ${cloud.join(", ")}.`}
      </p>
      <datalist id={OLLAMA_LIST}>
        {usable.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <Button size="small" onClick={found.reload}>
        Check again
      </Button>
    </Note>
  );
}
