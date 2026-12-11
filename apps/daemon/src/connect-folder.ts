// `commons connect folder <path>` (LLD-10): connects a local markdown folder,
// such as `docs/`, `adr/`, or a notes vault, to the project on this device
// and imports it once. It only reads the folder. Its files' text goes to
// every teammate through sync, so the first time it shows what it will
// import, the file count and the folder's label (never its path), and asks
// for a typed yes; `--yes` answers ahead, for scripts. The folder's path
// stays in this device's sources file and is never synced or printed.

import { realpath } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, resolve, sep } from "node:path";
import {
  type ImportSink,
  isFolderLabel,
  labelFromName,
  MAX_FOLDER_LABEL_LENGTH,
} from "@commons/core/sources";
import { terminalSafe } from "./acp/render.js";
import {
  type Io,
  isTerminal,
  NotReadyError,
  readLine,
  requireIdentity,
  UsageError,
} from "./commands.js";
import { remoteSink } from "./connect-source.js";
import {
  type ConnectedSource,
  importConnectedSource,
  importSummary,
  loadSources,
  projectSink,
  refusalText,
  SOURCE_REFRESH_MINUTES,
  type SourceImportOutcome,
  SourceSetupError,
  saveSource,
  stopText,
} from "./connected-sources.js";
import { FolderReadError, readFolder } from "./folder-reader.js";
import type { CommonsHome } from "./home.js";
import { StoreHost } from "./host.js";
import { StoreBusyError } from "./open-project.js";
import { resolveProject } from "./project.js";
import { pollUntil } from "./sync/join.js";

/** How long the import waits for what it wrote to reach the relay. */
const SEND_WAIT_MS = 15_000;

export type FolderCommandOptions = {
  path?: string;
  /** The label its items go by, instead of the folder's name. */
  name?: string;
  /** Answers the first-time question ahead, for scripts. */
  yes: boolean;
  project?: string;
};

type FolderSource = Extract<ConnectedSource, { system: "folder" }>;

function currentUser(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

// The label: --name, else the folder's name. A name that is the user's
// name would put it in every item, so that one needs --name.
function folderLabel(path: string, name: string | undefined): string {
  if (name !== undefined) {
    if (!isFolderLabel(name)) {
      throw new UsageError(
        `--name must be one word of at most ${MAX_FOLDER_LABEL_LENGTH} characters, with no space, slash, backslash, or percent sign, and not starting with a dot.`,
      );
    }
    return name;
  }
  const label = labelFromName(basename(path));
  if (label === null || label.toLowerCase() === currentUser()?.toLowerCase()) {
    throw new UsageError(
      "Name this folder with --name <label>: its own name would put your user name or nothing in every item.",
    );
  }
  return label;
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

/** `commons connect folder <path> [--name <label>] [--yes] [--project <id>]`. */
export async function connectFolderCommand(
  home: CommonsHome,
  options: FolderCommandOptions,
  io: Io,
): Promise<number> {
  if (options.path === undefined || options.path === "") {
    throw new UsageError("Name the folder: commons connect folder <path>.");
  }
  const target = resolve(options.path);
  // The home folder, or a folder above it, would put the user's name and
  // every file under it into the paths every teammate sees.
  const real = await realpath(target).catch(() => target);
  const homeFolder = await realpath(homedir()).catch(() => homedir());
  if (real === homeFolder || homeFolder.startsWith(real.endsWith(sep) ? real : `${real}${sep}`)) {
    throw new UsageError(
      "Connect a folder inside your home folder, such as a project's docs, not your home folder or one above it.",
    );
  }
  const label = folderLabel(target, options.name);
  const identity = await requireIdentity(home);
  const settings = await resolveProject(home, options.project);
  const out = (text: string) => io.stdout.write(`${text}\n`);
  const connected = await loadSources(home, settings.id);
  const clash = connected.find(
    (source) => source.system === "folder" && source.label === label && source.target !== target,
  );
  if (clash !== undefined) {
    throw new UsageError(
      `Another connected folder is named "${label}". Name this one with --name <label>.`,
    );
  }
  const existing = connected.find(
    (source): source is FolderSource => source.system === "folder" && source.target === target,
  );
  let read: Awaited<ReturnType<typeof readFolder>>;
  try {
    read = await readFolder(target);
  } catch (error) {
    throw error instanceof FolderReadError ? new NotReadyError(error.message) : error;
  }
  const count = read.files.length + read.tooLarge + read.tooMany;
  // The folder is an item of its own, so the import's count is one more.
  const imported =
    read.files.length === count ? plural(count, "file") : `${read.files.length} of them`;
  out(
    `The folder "${label}" has ${plural(count, "markdown file")}. Commons only reads it, and imports ${imported} (plus the folder itself) into "${terminalSafe(settings.name)}".`,
  );
  // The first time, or under a new label: a person agrees that the text of
  // these files goes to every teammate.
  if (existing?.label !== label && !options.yes) {
    if (!isTerminal(io.stdin)) {
      throw new UsageError(
        "connect folder asks you to type yes the first time, so it needs a terminal. Pass --yes to answer ahead.",
      );
    }
    io.stderr.write(
      "The text of these files goes to every teammate on the project and their agents. Type yes to import: ",
    );
    if ((await readLine(io.stdin, { blank: true })).trim().toLowerCase() !== "yes") {
      out("Nothing was imported.");
      return 1;
    }
  }
  const source: FolderSource = { system: "folder", target, label, cursor: null };

  let host: StoreHost | undefined;
  let sink: ImportSink;
  try {
    host = await StoreHost.start({
      home,
      settings,
      identity,
      onNotice: (text) => out(`  ${text}`),
    });
    sink = projectSink(host.project);
  } catch (error) {
    if (!(error instanceof StoreBusyError)) {
      throw error;
    }
    // Another process holds the store: the import writes through it.
    const remote = await remoteSink(home, settings.id);
    if (remote === undefined) {
      await home.ensure();
      await saveSource(home, settings.id, source);
      throw new NotReadyError(
        `Project "${terminalSafe(settings.name)}" is open in another Commons process that cannot import, so nothing was imported. The folder is saved as connected. Stop the other process and run this again.`,
      );
    }
    sink = remote;
  }
  const cancel = new AbortController();
  const onInterrupt = () => cancel.abort();
  process.once("SIGINT", onInterrupt);
  try {
    let outcome: SourceImportOutcome;
    try {
      outcome = await importConnectedSource(source, {
        home,
        sink,
        projectId: settings.id,
        tokens: {},
        signal: cancel.signal,
      });
    } catch (error) {
      if (error instanceof SourceSetupError) {
        throw new NotReadyError(refusalText(error));
      }
      throw error;
    }
    out(importSummary(outcome));
    for (const note of outcome.notes) {
      out(`  ${note}`);
    }
    const stopped = stopText(outcome);
    if (stopped !== null) {
      out(stopped);
    }
    const sync = host?.project.sync;
    if (outcome.written > 0 && host === undefined) {
      out("The Commons process that holds the project sends it to teammates.");
    } else if (outcome.written > 0 && sync !== undefined) {
      const sent = await pollUntil(
        () => sync.client.status.state === "live" && sync.client.status.outbox === 0,
        SEND_WAIT_MS,
        cancel.signal,
      );
      out(
        sent
          ? "Teammates get it through sync."
          : "Not everything reached the relay yet. It goes when a Commons process for this project reaches it, such as commons sync.",
      );
    }
    if (stopped !== null) {
      return 1;
    }
    out(
      `Connected. commons run refreshes it every ${SOURCE_REFRESH_MINUTES} minutes. Agents cite a file as folder:${label}/<path>.`,
    );
    return 0;
  } finally {
    process.off("SIGINT", onInterrupt);
    await host?.close();
  }
}
