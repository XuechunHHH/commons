// Settings: your name, members and invites, sync, export and import, and the
// optional assistant's provider and key. The key is kept in this browser,
// encrypted with a key scripts cannot export, and never shown again.

import { type FormEvent, useState } from "react";
import { ASSISTANT_PROVIDERS, type AssistantProvider } from "../../shared/protocol";
import { useApi, useClient, useHello } from "../api";
import { count } from "../ui/format";
import { Button, Field, inputClass, Note, Skeleton } from "../ui/ui";
import { ImportButton } from "./ImportButton";
import styles from "./screens.module.css";

const PROVIDER_LABELS: Record<AssistantProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
};

function download(fileName: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(
    new Blob([bytes as BlobPart], { type: "application/octet-stream" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function YourName() {
  const client = useClient();
  const hello = useHello();
  const [name, setName] = useState(hello?.me.name ?? "");
  const [message, setMessage] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const me = await client.call("renameMe", { name });
      setMessage(`Saved. Teammates will see you as ${me.name}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <form className={styles.form} onSubmit={submit}>
      <Field label="Your name" hint={message ?? "Shown to teammates next to what you record."}>
        {(props) => (
          <span className={styles.inlineField}>
            <input
              {...props}
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={hello?.limits.name}
              required
            />
            <Button type="submit" disabled={name.trim() === "" || name === hello?.me.name}>
              Save
            </Button>
          </span>
        )}
      </Field>
    </form>
  );
}

function Assistant() {
  const client = useClient();
  const settings = useApi("assistant", {});
  // null until the person picks: then the saved provider, or the first one.
  const [picked, setPicked] = useState<AssistantProvider | null>(null);
  const [key, setKey] = useState("");
  const [message, setMessage] = useState<string | null>(null);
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
  const saved = settings.data.provider;
  const provider = picked ?? saved ?? ASSISTANT_PROVIDERS[0];
  const save = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await client.call("saveAssistant", { provider, key });
      setKey("");
      setMessage("Saved in this browser. It goes only to the provider you picked.");
      settings.reload();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <form className={styles.form} onSubmit={save}>
      <p className={styles.muted}>
        The optional assistant uses your own key. Commons stores it encrypted in this browser and
        sends it only to the provider. The assistant itself arrives in a later build.
      </p>
      {settings.data.hasKey ? (
        <Note
          title={saved === null ? "A key is saved" : `A ${PROVIDER_LABELS[saved]} key is saved`}
        >
          <Button
            size="small"
            onClick={async () => {
              try {
                await client.call("clearAssistant", {});
                setMessage("Removed.");
                settings.reload();
              } catch (error) {
                setMessage(error instanceof Error ? error.message : String(error));
              }
            }}
          >
            Remove the key
          </Button>
        </Note>
      ) : null}
      <div className={styles.formRow}>
        <div style={{ minWidth: 160 }}>
          <Field label="Provider">
            {(props) => (
              <select
                {...props}
                className={inputClass}
                value={provider}
                onChange={(event) => setPicked(event.target.value as AssistantProvider)}
              >
                {ASSISTANT_PROVIDERS.map((name) => (
                  <option key={name} value={name}>
                    {PROVIDER_LABELS[name]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <div style={{ flex: 1, minWidth: 220 }}>
          <Field label="API key" hint={message ?? undefined}>
            {(props) => (
              <input
                {...props}
                className={inputClass}
                type="password"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
        </div>
        <Button type="submit" disabled={key.trim() === ""}>
          Save key
        </Button>
      </div>
    </form>
  );
}

/** An invite link, made on request and shown once, with a copy button. */
function Invite({
  project,
  canInvite,
  synced,
}: {
  project: string;
  canInvite: boolean;
  synced: boolean;
}) {
  const client = useClient();
  const [link, setLink] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!synced) {
    return (
      <p className={styles.muted}>
        This project lives only on this device, so it can't be shared. Projects you create from now
        on sync, and can be.
      </p>
    );
  }
  if (!canInvite) {
    return (
      <p className={styles.muted}>Only the project's creator can invite people in this version.</p>
    );
  }
  const make = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const made = await client.call("invite", { project, site: window.location.origin });
      setLink(made.link);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.form}>
      {link === null ? (
        <div>
          <Button variant="primary" onClick={make} disabled={busy}>
            {busy ? "Making a link" : "Make an invite link"}
          </Button>
        </div>
      ) : (
        <Field
          label="Invite link"
          hint="Works once, for 7 days. Anyone who has it can join, so send it privately."
        >
          {(props) => (
            <span className={styles.inlineField}>
              <input {...props} className={inputClass} value={link} readOnly spellCheck={false} />
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(link);
                    setMessage("Copied.");
                  } catch {
                    setMessage("Select the link and copy it.");
                  }
                }}
              >
                Copy
              </Button>
            </span>
          )}
        </Field>
      )}
      <p className={styles.muted} role="status" aria-live="polite">
        {message ?? (link === null ? "An invite link lets a teammate join with no account." : null)}
      </p>
    </div>
  );
}

/** Pause sync, and the relay every project syncs through. */
function SyncSettingsSection() {
  const client = useClient();
  const hello = useHello();
  const settings = hello?.sync;
  const [url, setUrl] = useState<string | null>(null);
  // What the person just picked, shown until the worker's notice catches up.
  const [pausedChoice, setPausedChoice] = useState<boolean | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  if (settings === undefined) {
    return <Skeleton lines={2} label="Loading the sync settings" />;
  }
  const shown = url ?? settings.relayUrl;
  const save = async (next: string) => {
    try {
      const saved = await client.call("setRelayUrl", { url: next });
      setUrl(null);
      setMessage(`Projects now sync through ${saved.relayUrl}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className={styles.form}>
      <p className={styles.muted}>
        Changes travel encrypted through a relay, which stores them only until your teammates have
        them, and can't read them.
      </p>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={pausedChoice ?? settings.paused}
          onChange={async (event) => {
            const paused = event.target.checked;
            setPausedChoice(paused);
            try {
              await client.call("setSyncPaused", { paused });
              setMessage(
                paused
                  ? "Sync is paused. You can keep working; changes wait here until you resume."
                  : "Sync resumed.",
              );
            } catch (error) {
              setPausedChoice(null);
              setMessage(error instanceof Error ? error.message : String(error));
            }
          }}
        />
        Pause sync on this device
      </label>
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          void save(shown);
        }}
      >
        <Field
          label="Relay"
          hint={
            settings.relayUrl === settings.defaultRelayUrl
              ? "The default relay. You can run your own and enter its address here."
              : `Your own relay. The default is ${settings.defaultRelayUrl}.`
          }
        >
          {(props) => (
            <span className={styles.inlineField}>
              <input
                {...props}
                className={inputClass}
                value={shown}
                onChange={(event) => setUrl(event.target.value)}
                spellCheck={false}
                autoComplete="off"
              />
              <Button type="submit" disabled={shown === settings.relayUrl}>
                Save
              </Button>
            </span>
          )}
        </Field>
        {settings.relayUrl !== settings.defaultRelayUrl ? (
          <div>
            <Button variant="quiet" size="small" onClick={() => save("")}>
              Use the Commons relay
            </Button>
          </div>
        ) : null}
      </form>
      <p className={styles.muted} role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}

/** The settings screen for one project. */
export function Settings({ project }: { project: string }) {
  const client = useClient();
  const hello = useHello();
  const header = useApi("header", { project });
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const synced = header.state === "ready" && header.data.sync !== null;
  const template = header.state === "ready" ? header.data.template : null;
  return (
    <div className={`${styles.stack} ${styles.column}`} style={{ gap: "var(--s-7)" }}>
      <section className={styles.section} aria-labelledby="you-title">
        <h2 id="you-title">You</h2>
        <YourName />
      </section>

      <section className={styles.section} aria-labelledby="members-title">
        <h2 id="members-title">Members and invites</h2>
        {header.state === "loading" ? (
          <Skeleton lines={2} label="Loading the members" />
        ) : header.state === "error" ? (
          <Note tone="error" title="The members couldn't be read">
            {header.error.message}
          </Note>
        ) : (
          <ul className={styles.list}>
            {header.data.members.map((member) => (
              <li key={member.id} className={styles.row}>
                <span>{member.name}</span>
                {member.id === hello?.me.id ? (
                  <span className={styles.muted}>This device</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {header.state === "ready" ? (
          <Invite project={project} canInvite={header.data.canInvite} synced={synced} />
        ) : null}
      </section>

      {template !== null ? (
        <section className={styles.section} aria-labelledby="rules-title">
          <h2 id="rules-title">Working rules</h2>
          <p className={styles.muted}>
            From the {template.name} template. Every agent in this project gets these rules.
          </p>
          <ul className={styles.list}>
            {template.rules.map((rule) => (
              <li key={rule}>{rule}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className={styles.section} aria-labelledby="sync-title">
        <h2 id="sync-title">Sync</h2>
        <SyncSettingsSection />
      </section>

      <section className={styles.section} aria-labelledby="export-title">
        <h2 id="export-title">Export and import</h2>
        <p className={styles.muted}>
          {synced
            ? "Export saves this project to a .commons file, sealed with the project's key. Any member's device can import it to merge what it holds."
            : "Export saves this project's events to a .commons.json file. It isn't encrypted or signed, so treat it like any document. Importing it in another browser creates the project there."}
        </p>
        <div className={styles.formRow}>
          <Button
            onClick={async () => {
              try {
                const file = await client.call("exportProject", { project });
                download(file.fileName, file.bytes);
                setExportMessage(
                  `Downloaded ${file.fileName}, ${count(file.eventCount, "event")}.`,
                );
              } catch (error) {
                setExportMessage(error instanceof Error ? error.message : String(error));
              }
            }}
          >
            Export this project
          </Button>
          <ImportButton label="Import a project file" />
        </div>
        <p className={styles.muted} role="status">
          {exportMessage}
        </p>
      </section>

      <section className={styles.section} aria-labelledby="assistant-title">
        <h2 id="assistant-title">Assistant</h2>
        <Assistant />
      </section>
    </div>
  );
}
