// Settings, Shared setup (LLD-13): the skills and MCP servers the project
// shares, a form for each, and Remove for the person who shared one or the
// project's creator. Skills show as plain text, never as markup. The
// browser never runs an MCP server; it only shows the config.

import { type ChangeEvent, type FormEvent, useRef, useState } from "react";
import type { SetupView, SharedServerRow, SharedSkillRow } from "../../shared/protocol";
import { useApi, useClient } from "../api";
import { count, formatDay } from "../ui/format";
import {
  Button,
  Dialog,
  dialogActionsClass,
  Field,
  inputClass,
  Note,
  Skeleton,
  Tag,
} from "../ui/ui";
import styles from "./screens.module.css";

/**
 * Splits a command line into words, as a shell would for plain words and
 * '...' or "..." quotes. Returns null for an unclosed quote.
 */
export function splitCommandLine(line: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | null = null;
  for (const char of line) {
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else {
        word += char;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) {
        words.push(word);
        word = "";
        inWord = false;
      }
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote !== null) {
    return null;
  }
  if (inWord) {
    words.push(word);
  }
  return words;
}

/** Environment variable names, typed with commas or spaces between them. */
export function splitNames(text: string): string[] {
  return text.split(/[\s,]+/).filter((name) => name !== "");
}

/** A field of the share-a-server form. */
type ServerField = "name" | "description" | "command" | "env";

/** The field a refusal is about, by core's wording, so it shows under that field. */
export function serverFieldOf(message: string): ServerField {
  if (/environment variable/i.test(message)) {
    return "env";
  }
  if (/description/i.test(message)) {
    return "description";
  }
  if (/server name|Pick another name|shared MCP servers/i.test(message)) {
    return "name";
  }
  return "command";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function RemoveButton({
  project,
  id,
  name,
  onDone,
}: {
  project: string;
  id: string;
  name: string;
  onDone: (message: string) => void;
}) {
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className={styles.setupRemove}>
      {error === null ? null : (
        <span className={styles.setupError} role="alert">
          {error}
        </span>
      )}
      <Button
        variant="quiet"
        size="small"
        disabled={busy}
        aria-label={`Remove ${name}`}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await client.call("removeSetup", { project, id });
            onDone(`Removed ${name}.`);
          } catch (failure) {
            setError(errorText(failure));
          } finally {
            setBusy(false);
          }
        }}
      >
        Remove
      </Button>
    </span>
  );
}

function SkillItem({
  project,
  skill,
  onDone,
}: {
  project: string;
  skill: SharedSkillRow;
  onDone: (message: string) => void;
}) {
  return (
    <li className={styles.setupItem}>
      <div className={styles.row}>
        <span className={styles.setupName}>{skill.name}</span>
        {skill.canRemove ? (
          <RemoveButton project={project} id={skill.id} name={skill.name} onDone={onDone} />
        ) : null}
      </div>
      <p className={styles.setupText}>{skill.description}</p>
      <p className={styles.muted}>
        Shared by {skill.sharedBy.me ? "you" : skill.sharedBy.name}, {formatDay(skill.at)}
      </p>
      <details className={styles.setupDetails}>
        <summary>View</summary>
        {/* Plain text: a skill's markdown is never rendered as markup. */}
        <pre className={styles.setupBody}>{skill.body}</pre>
      </details>
    </li>
  );
}

function ServerItem({
  project,
  server,
  onDone,
}: {
  project: string;
  server: SharedServerRow;
  onDone: (message: string) => void;
}) {
  return (
    <li className={styles.setupItem}>
      <div className={styles.row}>
        <span className={styles.setupName}>{server.name}</span>
        {server.canRemove ? (
          <RemoveButton project={project} id={server.id} name={server.name} onDone={onDone} />
        ) : null}
      </div>
      <p className={styles.setupText}>{server.description}</p>
      <code className={styles.setupCommand}>{server.command}</code>
      {server.env.length > 0 ? (
        <ul className={styles.setupChips} aria-label={`Environment variables for ${server.name}`}>
          {server.env.map((name) => (
            <li key={name}>
              <Tag tone="outline">{name}</Tag>
            </li>
          ))}
        </ul>
      ) : null}
      <p className={styles.muted}>Runs only on computers that approve it:</p>
      <code className={styles.setupCommand}>commons setup approve {server.name}</code>
      <p className={styles.muted}>
        Shared by {server.sharedBy.me ? "you" : server.sharedBy.name}, {formatDay(server.at)}
      </p>
    </li>
  );
}

function ShareSkill({
  project,
  view,
  open,
  onClose,
  onDone,
}: {
  project: string;
  view: SetupView;
  open: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const client = useClient();
  const file = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0];
    event.target.value = "";
    if (picked === undefined) {
      return;
    }
    // Front matter adds a little to the skill's own limit, which the worker checks.
    if (picked.size > view.limits.skillBytes * 2) {
      setError("That file is too large for a skill.");
      return;
    }
    setError(null);
    setText(await picked.text());
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const shared = await client.call("shareSkill", { project, text });
      const secrets =
        shared.removed === 0
          ? " No secrets found."
          : ` Removed ${count(shared.removed, "secret")} first.`;
      onDone(
        `${shared.replaced ? `Shared a new version of ${shared.name}.` : `Shared ${shared.name}.`}${secrets}`,
      );
      setText("");
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} title="Share a skill" onClose={onClose}>
      <form className={styles.form} onSubmit={submit}>
        <Note>{view.trustNote}</Note>
        <Field
          label="SKILL.md"
          hint="Front matter with a name and a description, then the instructions."
          error={error}
        >
          {(props) => (
            <textarea
              {...props}
              className={`${inputClass} ${styles.setupTextarea}`}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={
                "---\nname: release-notes\ndescription: How we write release notes\n---\n"
              }
              spellCheck={false}
              required
              data-autofocus=""
            />
          )}
        </Field>
        <input
          ref={file}
          type="file"
          accept=".md,.markdown,text/markdown,text/plain"
          className="visually-hidden"
          tabIndex={-1}
          aria-label="Skill file to upload"
          onChange={onFile}
          data-testid="skill-file"
        />
        <div className={dialogActionsClass}>
          <Button onClick={() => file.current?.click()}>Upload a .md file</Button>
          <Button variant="primary" type="submit" disabled={busy || text.trim() === ""}>
            {busy ? "Sharing" : "Share skill"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function ShareServer({
  project,
  view,
  open,
  onClose,
  onDone,
}: {
  project: string;
  view: SetupView;
  open: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const client = useClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [command, setCommand] = useState("");
  const [env, setEnv] = useState("");
  const [error, setError] = useState<{ field: ServerField; text: string } | null>(null);
  const errorOf = (field: ServerField) => (error?.field === field ? error.text : null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const words = splitCommandLine(command.trim());
    if (words === null || words.length === 0) {
      setError({ field: "command", text: "Close each quote in the command." });
      return;
    }
    const [first, ...args] = words as [string, ...string[]];
    const isUrl = words.length === 1 && /^https?:\/\//i.test(first);
    setBusy(true);
    try {
      const shared = await client.call("shareMcpServer", {
        project,
        name: name.trim(),
        description: description.trim(),
        transport: isUrl ? { type: "http", url: first } : { type: "stdio", command: first, args },
        env: splitNames(env),
      });
      onDone(
        shared.replaced ? `Shared a new version of ${name.trim()}.` : `Shared ${name.trim()}.`,
      );
      setName("");
      setDescription("");
      setCommand("");
      setEnv("");
      onClose();
    } catch (failure) {
      const text = errorText(failure);
      setError({ field: serverFieldOf(text), text });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} title="Share an MCP server" onClose={onClose}>
      <form className={styles.form} onSubmit={submit}>
        <Field label="Name" hint="Lowercase letters, digits, and dashes." error={errorOf("name")}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="linear"
              autoComplete="off"
              spellCheck={false}
              required
              data-autofocus=""
            />
          )}
        </Field>
        <Field label="Description" error={errorOf("description")}>
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={view.limits.description}
              autoComplete="off"
              required
            />
          )}
        </Field>
        <Field
          label="Command or URL"
          hint="Such as npx -y @acme/mcp, or an https URL."
          error={errorOf("command")}
        >
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              required
            />
          )}
        </Field>
        <Field
          label="Environment variables"
          hint="Names only, such as LINEAR_API_KEY. Values stay on each computer."
          error={errorOf("env")}
        >
          {(props) => (
            <input
              {...props}
              className={inputClass}
              value={env}
              onChange={(event) => setEnv(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <div className={dialogActionsClass}>
          <Button
            variant="primary"
            type="submit"
            disabled={
              busy || name.trim() === "" || description.trim() === "" || command.trim() === ""
            }
          >
            {busy ? "Sharing" : "Share server"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The project's shared skills and MCP servers, and the forms to share more. */
export function SetupSettings({ project }: { project: string }) {
  const setup = useApi("setup", { project });
  const [sharing, setSharing] = useState<"skill" | "server" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  if (setup.state === "loading") {
    return <Skeleton lines={3} label="Loading the shared setup" />;
  }
  if (setup.state === "error") {
    return (
      <Note tone="error" title="The shared setup couldn't be read">
        {setup.error.message}
      </Note>
    );
  }
  const view = setup.data;
  // The worker's change notice reloads the lists too; this one doesn't wait for it.
  const done = (text: string) => {
    setMessage(text);
    setup.reload();
  };
  return (
    <div className={styles.form}>
      <p className={styles.muted}>Skills and MCP servers shared with this project.</p>
      <div className={styles.setupGroup}>
        <h3 className={styles.setupHeading}>Skills</h3>
        {view.skills.length === 0 ? (
          <p className={styles.muted}>No shared skills yet.</p>
        ) : (
          <ul className={styles.setupList} aria-label="Shared skills">
            {view.skills.map((skill) => (
              <SkillItem key={skill.id} project={project} skill={skill} onDone={done} />
            ))}
          </ul>
        )}
        <div>
          <Button onClick={() => setSharing("skill")}>Share a skill</Button>
        </div>
      </div>
      <div className={styles.setupGroup}>
        <h3 className={styles.setupHeading}>MCP servers</h3>
        {view.servers.length === 0 ? (
          <p className={styles.muted}>No shared MCP servers yet.</p>
        ) : (
          <ul className={styles.setupList} aria-label="Shared MCP servers">
            {view.servers.map((server) => (
              <ServerItem key={server.id} project={project} server={server} onDone={done} />
            ))}
          </ul>
        )}
        <div>
          <Button onClick={() => setSharing("server")}>Share an MCP server</Button>
        </div>
      </div>
      <p className={styles.muted} role="status" aria-live="polite">
        {message}
      </p>
      <ShareSkill
        project={project}
        view={view}
        open={sharing === "skill"}
        onClose={() => setSharing(null)}
        onDone={done}
      />
      <ShareServer
        project={project}
        view={view}
        open={sharing === "server"}
        onClose={() => setSharing(null)}
        onDone={done}
      />
    </div>
  );
}
