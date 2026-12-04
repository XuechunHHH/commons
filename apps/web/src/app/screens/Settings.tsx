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
    <form className={styles.formRow} onSubmit={submit}>
      <div style={{ flex: 1, minWidth: 220 }}>
        <Field label="Your name" hint={message ?? "Shown to teammates next to what you record."}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={200}
              required
            />
          )}
        </Field>
      </div>
      <Button type="submit" disabled={name.trim() === ""}>
        Save
      </Button>
    </form>
  );
}

function Assistant() {
  const client = useClient();
  const settings = useApi("assistant", {});
  const [provider, setProvider] = useState<AssistantProvider>("anthropic");
  const [key, setKey] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  if (settings.state !== "ready") {
    return <Skeleton lines={2} label="Loading the assistant settings" />;
  }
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
        <Note title={`A ${PROVIDER_LABELS[settings.data.provider ?? "anthropic"]} key is saved`}>
          <Button
            size="small"
            onClick={async () => {
              await client.call("clearAssistant", {});
              setMessage("Removed.");
              settings.reload();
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
                onChange={(event) => setProvider(event.target.value as AssistantProvider)}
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

/** The settings screen for one project. */
export function Settings({ project }: { project: string }) {
  const client = useClient();
  const hello = useHello();
  const header = useApi("header", { project });
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const syncReason =
    hello?.sync.state === "unavailable" ? hello.sync.reason : "Sync is on for this project.";
  return (
    <div className={`${styles.stack} ${styles.column}`} style={{ gap: "var(--s-7)" }}>
      <section className={styles.section} aria-labelledby="you-title">
        <h2 id="you-title">You</h2>
        <YourName />
      </section>

      <section className={styles.section} aria-labelledby="members-title">
        <h2 id="members-title">Members and invites</h2>
        {header.state === "ready" ? (
          <ul className={styles.lines}>
            {header.data.members.map((member) => (
              <li key={member.id} className={styles.line}>
                <span className={styles.lineLabel}>
                  {member.id === hello?.me.id ? "You" : "Member"}
                </span>
                <span className={styles.lineTitle}>{member.name}</span>
                <span className={styles.lineMeta} />
              </li>
            ))}
          </ul>
        ) : (
          <Skeleton lines={2} label="Loading the members" />
        )}
        <div className={styles.formRow}>
          <Button variant="primary" disabled aria-describedby="invite-status">
            Copy invite link
          </Button>
        </div>
        <p id="invite-status" className={styles.muted}>
          An invite link lets a teammate join with no account. {syncReason}
        </p>
      </section>

      <section className={styles.section} aria-labelledby="sync-title">
        <h2 id="sync-title">Sync</h2>
        <Note title="Sync is off">{syncReason}</Note>
        <label
          className={styles.muted}
          style={{ display: "inline-flex", gap: 8, alignItems: "center" }}
        >
          <input type="checkbox" disabled checked={false} onChange={() => undefined} />
          Pause sync (available once sync is)
        </label>
      </section>

      <section className={styles.section} aria-labelledby="export-title">
        <h2 id="export-title">Export and import</h2>
        <p className={styles.muted}>
          Export saves every event of this project to a file on your computer. The file is not
          encrypted or signed yet, so treat it like any document. Importing it in another browser
          creates the project there; merging two copies arrives with sync.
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
