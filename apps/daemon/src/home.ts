// The ~/.commons folder: device identity, one .rl store per project, the
// project settings, and the files that let local processes find each other.
// Everything here is private to the user: folders are 0700 and files 0600.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** The environment variable that moves the Commons folder, used by tests. */
export const COMMONS_HOME_ENV = "COMMONS_HOME";

/** The folder name under the user's home directory. */
export const COMMONS_DIR_NAME = ".commons";

/** File mode for every file Commons writes: read and write by the owner only. */
export const PRIVATE_FILE_MODE = 0o600;

/** Folder mode for every folder Commons creates. */
export const PRIVATE_DIR_MODE = 0o700;

/** The paths inside one Commons folder. */
export class CommonsHome {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** The folder from COMMONS_HOME, or ~/.commons. */
  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): CommonsHome {
    const override = env[COMMONS_HOME_ENV];
    return new CommonsHome(
      override !== undefined && override !== "" ? override : join(homedir(), COMMONS_DIR_NAME),
    );
  }

  /** This device's keys, its name, and the project keys it holds (mode 0600). */
  get keysFile(): string {
    return join(this.root, "keys.json");
  }

  /** The placeholder identity of earlier versions, which keys.json replaces. */
  get legacyIdentityFile(): string {
    return join(this.root, "identity.json");
  }

  get liveFile(): string {
    return join(this.root, "live.json");
  }

  get projectsDir(): string {
    return join(this.root, "projects");
  }

  get runDir(): string {
    return join(this.root, "run");
  }

  /**
   * Where npx starts agent adapters. It is a folder Commons owns, never the
   * person's repo: npx runs a package already in the working tree's
   * node_modules, and reads that tree's .npmrc, so a cloned repo could
   * otherwise replace the adapter or its registry.
   */
  get adaptersDir(): string {
    return join(this.root, "adapters");
  }

  /** The project's `.rl` store: its events and the graph built from them. */
  storeFile(project: string): string {
    return join(this.projectsDir, `${project}.rl`);
  }

  /** The project's local settings: name, goal, and template. */
  projectFile(project: string): string {
    return join(this.projectsDir, `${project}.json`);
  }

  /** A project's own folder, for what sync keeps. */
  projectDir(project: string): string {
    return join(this.projectsDir, project);
  }

  /** Sync's records for a project: envelopes, outbox, tombstones, manifests, and invites. */
  syncDir(project: string): string {
    return join(this.projectDir(project), "sync");
  }

  /** The sync state the process holding the store writes, for `commons status`. */
  syncStatusFile(project: string): string {
    return join(this.syncDir(project), "status.json");
  }

  /** The event IDs of a project in the order this device first saw them, for `brief`. */
  arrivalsFile(project: string): string {
    return join(this.projectsDir, `${project}.arrivals`);
  }

  /** This device's own bookkeeping for a project, such as each agent's brief cursor. */
  stateFile(project: string): string {
    return join(this.projectsDir, `${project}.state.json`);
  }

  /**
   * The sources connected on this device (LLD-10), each with its cursor.
   * Never a token: tokens come from the environment or stdin.
   */
  sourcesFile(project: string): string {
    return join(this.projectsDir, `${project}.sources.json`);
  }

  /**
   * The shared MCP servers this device's person approved (LLD-13), each by
   * the version's event ID. Only this device's: approvals are never events.
   */
  setupFile(project: string): string {
    return join(this.projectsDir, `${project}.setup.json`);
  }

  /** Event IDs the person chose to share, waiting for sync (LLD-04). */
  outboxFile(project: string): string {
    return join(this.projectsDir, `${project}.outbox.json`);
  }

  /**
   * The local socket of the process that holds a project's store open. The
   * name is a hash, because Unix socket paths are limited to about 100 bytes.
   */
  socketPath(project: string): string {
    const name = `commons-${shortHash(`${this.root}\0${project}`)}`;
    return process.platform === "win32"
      ? `\\\\.\\pipe\\${name}`
      : join(this.runDir, `${shortHash(project)}.sock`);
  }

  /** The token a process needs to use a project's socket. */
  socketTokenFile(project: string): string {
    return join(this.runDir, `${shortHash(project)}.json`);
  }

  /** Creates the folders, private to the user. */
  async ensure(): Promise<void> {
    for (const dir of [this.root, this.projectsDir, this.runDir, this.adaptersDir]) {
      await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
      await chmod(dir, PRIVATE_DIR_MODE);
    }
    // A package.json makes this folder npm's project root, so npx does not
    // look further up the tree for node_modules or .npmrc.
    const manifest = join(this.adaptersDir, "package.json");
    if ((await readJsonFile(manifest)) === undefined) {
      await writePrivateJson(manifest, { name: "commons-adapters", private: true });
    }
  }
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Writes JSON to a file readable only by the owner. It writes a temporary
 * file first and renames it, so a reader never sees half a file.
 */
export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await writePrivateFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Writes text to a file readable only by the owner, through a temporary file and a rename. */
export async function writePrivateFile(path: string, text: string): Promise<void> {
  // A random part, so two writes of one file in one process never share a temporary file.
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "w", PRIVATE_FILE_MODE);
  try {
    await handle.writeFile(text);
    await handle.chmod(PRIVATE_FILE_MODE);
    // On disk before the rename, so a power cut leaves the old file or the new one, never an empty one.
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

/** Reads a JSON file, or returns undefined if it does not exist. */
export async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Whether an error is a missing-file error. */
export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
