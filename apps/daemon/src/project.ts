// A project's local settings: its id, name, goal, and template. Core has no
// event for a project's goal or template yet, so this device keeps them in
// ~/.commons/projects/<id>.json until LLD-04 and LLD-08 share them.

import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { MAX_NAME_LENGTH, MAX_TEXT_LENGTH, PROJECT_ID_PATTERN } from "@commons/core";
import { z } from "zod";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import { DEFAULT_TEMPLATE, templateSchema } from "./template.js";

const settingsSchema = z.strictObject({
  id: z.string().regex(PROJECT_ID_PATTERN),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  goal: z.string().max(MAX_TEXT_LENGTH),
  /** The member id that created the project on this device. */
  creator: z.string(),
  template: templateSchema,
});

export type ProjectSettings = z.infer<typeof settingsSchema>;

/** Thrown when a project cannot be found or its settings are invalid. */
export class ProjectError extends Error {
  override readonly name = "ProjectError";
}

const PROJECT_ID_BYTES = 12;

/** A random project id: 12 random bytes as base64url, 16 characters, never starting with `-`. */
export function randomProjectId(): string {
  // An id that starts with "-" reads as an option on the command line.
  for (;;) {
    const id = randomBytes(PROJECT_ID_BYTES).toString("base64url");
    if (!id.startsWith("-")) {
      return id;
    }
  }
}

/** Writes a new project's settings. */
export async function createProjectSettings(
  home: CommonsHome,
  settings: Omit<ProjectSettings, "template"> & { template?: ProjectSettings["template"] },
): Promise<ProjectSettings> {
  const value = settingsSchema.parse({ template: DEFAULT_TEMPLATE, ...settings });
  await home.ensure();
  await writePrivateJson(home.projectFile(value.id), value);
  return value;
}

/** Reads a project's settings, or throws ProjectError with what to do. */
export async function loadProjectSettings(
  home: CommonsHome,
  project: string,
): Promise<ProjectSettings> {
  if (!PROJECT_ID_PATTERN.test(project)) {
    throw new ProjectError(`"${project}" is not a project id.`);
  }
  const value = await readJsonFile(home.projectFile(project));
  if (value === undefined) {
    throw new ProjectError(
      `No project "${project}" on this device. Run "commons connect" to create or join one.`,
    );
  }
  const parsed = settingsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined ? "" : ` ${issue.path.join(".")}: ${issue.message}.`;
    throw new ProjectError(`${home.projectFile(project)} is not valid project settings.${where}`);
  }
  return parsed.data;
}

/** The ids of every project on this device, sorted. */
export async function listProjects(home: CommonsHome): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(home.projectsDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^[A-Za-z0-9_-]+\.rl$/.test(name))
    .map((name) => name.slice(0, -".rl".length))
    .sort();
}

/**
 * The project to use: the one named, or the only project on this device.
 * Throws ProjectError naming the choices when it is ambiguous.
 */
export async function resolveProject(
  home: CommonsHome,
  named: string | undefined,
): Promise<ProjectSettings> {
  if (named !== undefined) {
    return loadProjectSettings(home, named);
  }
  const projects = await listProjects(home);
  const [only] = projects;
  if (projects.length === 1 && only !== undefined) {
    return loadProjectSettings(home, only);
  }
  if (projects.length === 0) {
    throw new ProjectError('No project on this device yet. Run "commons connect" first.');
  }
  throw new ProjectError(
    `This device has ${projects.length} projects. Pick one with --project: ${projects.join(", ")}`,
  );
}
