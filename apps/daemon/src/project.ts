// A project's local settings: its id, name, goal, template, and sync
// settings, in ~/.commons/projects/<id>.json. A device that joins by invite
// gets the name, goal, template, and creator from the invite bundle.

import { readdir } from "node:fs/promises";
import { MAX_NAME_LENGTH, MAX_TEXT_LENGTH, PROJECT_ID_PATTERN } from "@commons/core";
import { z } from "zod";
import { terminalSafe } from "./acp/render.js";
import { type CommonsHome, readJsonFile, writePrivateJson } from "./home.js";
import { DEFAULT_TEMPLATE, type Template, templateFromSettings } from "./template.js";

// The settings without the template, which core's parseTemplate checks.
const settingsSchema = z.strictObject({
  id: z.string().regex(PROJECT_ID_PATTERN),
  name: z.string().min(1).max(MAX_NAME_LENGTH),
  goal: z.string().max(MAX_TEXT_LENGTH),
  /** The member id that created the project. */
  creator: z.string(),
  template: z.unknown(),
  /**
   * Sync's settings: the relay, and which project keys this device holds,
   * by epoch and key ID (the keys themselves are in keys.json).
   */
  sync: z
    .strictObject({
      relay: z.string().url().optional(),
      keys: z.array(z.strictObject({ epoch: z.int().nonnegative(), keyId: z.string() })),
    })
    .optional(),
});

export type ProjectSettings = Omit<z.infer<typeof settingsSchema>, "template"> & {
  template: Template;
};

/** Thrown when a project cannot be found or its settings are invalid. */
export class ProjectError extends Error {
  override readonly name = "ProjectError";
}

/** Writes a new project's settings. */
export async function createProjectSettings(
  home: CommonsHome,
  settings: Omit<ProjectSettings, "template"> & { template?: ProjectSettings["template"] },
): Promise<ProjectSettings> {
  const parsed = settingsSchema.parse({ template: DEFAULT_TEMPLATE, ...settings });
  const value: ProjectSettings = {
    ...parsed,
    template: templateFromSettings(parsed.template).template,
  };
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
  let template: { template: Template; upgraded: boolean };
  try {
    template = templateFromSettings(parsed.data.template);
  } catch (error) {
    throw new ProjectError(
      `${home.projectFile(project)} has an invalid template. ${(error as Error).message}.`,
    );
  }
  const settings: ProjectSettings = { ...parsed.data, template: template.template };
  // A project made before templates moved to core gets the default template, written back once.
  if (template.upgraded) {
    await writePrivateJson(home.projectFile(project), settings);
  }
  return settings;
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
  const choices = await Promise.all(
    projects.map(async (id) => {
      const settings = await loadProjectSettings(home, id).catch(() => undefined);
      // The name comes from an invite, so it is made safe for the terminal.
      const name = settings === undefined ? id : terminalSafe(settings.name);
      return `${name} (--project=${id})`;
    }),
  );
  throw new ProjectError(
    `This device has ${projects.length} projects. Pick one: ${choices.join(", ")}`,
  );
}
