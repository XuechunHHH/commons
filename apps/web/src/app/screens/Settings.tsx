// Settings: your name, members and invites, shared setup, sources, sync,
// export and import, and the optional assistant's provider and key. The key
// is kept in this browser, encrypted with a key scripts cannot export, and
// never shown again.

import { type FormEvent, useState } from "react";
import { DEFAULT_SITE_URL } from "../../shared/relay";
import { useApi, useClient, useHello } from "../api";
import { AssistantSettings } from "../assistant/AssistantSettings";
import { count, formatDateTime } from "../ui/format";
import { Button, Field, inputClass, Note, Skeleton } from "../ui/ui";
import { ImportButton } from "./ImportButton";
import { SetupSettings } from "./SetupSettings";
import { SourcesSettings } from "./SourcesSettings";
import styles from "./screens.module.css";

// L3 builds name the local preview here, so the second browser opens the link locally.
const INVITE_SITE = String(import.meta.env.VITE_COMMONS_SITE_URL || DEFAULT_SITE_URL);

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

/** An invite link, made on request and shown once, with a copy button. */
function Invite({
  project,
  canInvite,
  synced,
  sample,
  imported,
}: {
  project: string;
  canInvite: boolean;
  synced: boolean;
  sample: boolean;
  imported: boolean;
}) {
  const client = useClient();
  const [link, setLink] = useState<{ link: string; expiresAt: number } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!synced) {
    return (
      <p className={styles.muted}>
        {sample
          ? "This is the sample project. It stays in this browser. Copy it into a real project from its Brief to invite teammates."
          : imported
            ? "This project came from a file, so it stays in this browser. Projects you create here sync and can be shared."
            : "This project was made before sync, so it stays in this browser. New projects sync and can be shared."}
      </p>
    );
  }
  if (!canInvite) {
    return (
      <p className={styles.muted}>
        Only the project's admins can invite people. In this version, that is its creator.
      </p>
    );
  }
  const make = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const made = await client.call("invite", { project, site: INVITE_SITE });
      setLink(made);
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
          hint={`Works once, until ${formatDateTime(link.expiresAt)}. Anyone who has it can join, so send it privately. Keep this project open in this browser until your teammate is in.`}
        >
          {(props) => (
            <span className={styles.inlineField}>
              <input
                {...props}
                className={inputClass}
                value={link.link}
                readOnly
                spellCheck={false}
              />
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(link.link);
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
        Changes travel encrypted through a relay, which can't read them. The relay keeps them so
        teammates can catch up, and deletes a project after 30 days with no activity.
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
              ? "The default relay. Everyone on a project uses the same one. This site can also connect to a relay on this computer, at ws://127.0.0.1:<port>."
              : `A relay on this computer. Everyone on a project uses the same one. Clear the field and save to use the default, ${settings.defaultRelayUrl}.`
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
          <Invite
            project={project}
            canInvite={header.data.canInvite}
            synced={synced}
            sample={header.data.sample}
            imported={header.data.imported}
          />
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

      <section className={styles.section} aria-labelledby="setup-title">
        <h2 id="setup-title">Shared setup</h2>
        <SetupSettings project={project} />
      </section>

      <section className={styles.section} aria-labelledby="sources-title">
        <h2 id="sources-title">Sources</h2>
        <SourcesSettings project={project} />
      </section>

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
        <AssistantSettings />
      </section>
    </div>
  );
}
