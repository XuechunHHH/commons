// The invite a Commons device makes, and what its bundle carries besides the
// project key: what a new device needs to open the project. The web app
// reads the same payload (apps/web, `readInvitePayload`), so a link from
// `commons invite` opens in the browser; the web app's tests import this
// module. Its own imports are core only, which keeps those tests simple;
// nothing checks that, and the web app's build never includes it.
// ponytail: two copies of one payload; move the type, writer, and reader
// into core once the owner settles its shape.

import { type CreatedInvite, createInvite, type JsonValue } from "@commons/core";

/** What an invite bundle carries besides the project key. */
export type InviteProject = {
  name: string;
  goal: string;
  creator: string;
  template: unknown;
  /**
   * The first manifest, whose hash is the project ID. The new device gets
   * the rest of the chain from the relay. (Older bundles carry the whole chain.)
   */
  manifests: unknown[];
};

/** Thrown for an invite payload that is not a Commons project. */
export class InvitePayloadError extends Error {
  override readonly name = "InvitePayloadError";
}

/**
 * Makes an invite for a project: the link, the bundle for the relay, and
 * the manifest entry. Only the given epoch's key goes in the bundle; whether
 * a new member gets earlier epochs' keys is the owner's call (AGENTS.md,
 * encryption design).
 */
export function createProjectInvite(input: {
  site: string;
  project: { id: string; name: string; goal: string; creator: string; template: unknown };
  /** The verified manifest chain, first to last. Only the first goes in the bundle. */
  manifests: readonly unknown[];
  epoch: number;
  projectKey: Uint8Array;
  now: number;
}): Promise<CreatedInvite> {
  const { project } = input;
  const payload: InviteProject = {
    name: project.name,
    goal: project.goal,
    creator: project.creator,
    template: project.template,
    manifests: input.manifests.slice(0, 1),
  };
  return createInvite({
    site: input.site,
    project: project.id,
    epoch: input.epoch,
    projectKey: input.projectKey,
    members: JSON.parse(JSON.stringify(payload)) as JsonValue,
    now: input.now,
  });
}

/** Reads an invite payload, or throws InvitePayloadError. */
export function readInviteProject(value: unknown): InviteProject {
  const record = value as Partial<InviteProject> | null;
  if (
    typeof record?.name !== "string" ||
    typeof record.goal !== "string" ||
    typeof record.creator !== "string" ||
    !Array.isArray(record.manifests)
  ) {
    throw new InvitePayloadError("The invite does not hold a Commons project.");
  }
  return {
    name: record.name,
    goal: record.goal,
    creator: record.creator,
    template: record.template,
    manifests: record.manifests,
  };
}
