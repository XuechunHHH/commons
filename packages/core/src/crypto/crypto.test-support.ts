// Shared setup for the crypto tests. Excluded from the build.

import type { JsonValue } from "../canonical.js";
import { sha256Hex } from "../hash.js";
import { fromUtf8 } from "./bytes.js";
import { canonicalBytes } from "./canonical.js";
import { DeviceRegistry } from "./devices.js";
import {
  type OpenEnvelopeInput,
  type OpenedEnvelope,
  openEnvelope,
  type SealedEnvelope,
  sealEnvelope,
} from "./envelope.js";
import {
  type DeviceKeys,
  deviceIdOf,
  generateDeviceKeys,
  generateProjectKey,
  memberIdOf,
  type SigningKeyPair,
} from "./keys.js";
import { createProject, type RelayManifest } from "./manifest.js";

/** LLD-02's event ID: SHA-256 of the canonical JSON, as lowercase hex. */
export function testEventId(bytes: Uint8Array): Promise<string> {
  return sha256Hex(fromUtf8(bytes));
}

/** Whether a test event is a `MemberAdded` for the signing author, as LLD-02's parser would check. */
export function isTestMemberAdded(bytes: Uint8Array, signer: { readonly author: string }): boolean {
  const value = JSON.parse(fromUtf8(bytes)) as { type?: unknown; member?: unknown };
  return value.type === "MemberAdded" && value.member === signer.author;
}

export interface TestMember {
  readonly keys: DeviceKeys;
  readonly memberId: string;
  readonly deviceId: string;
}

export async function newMember(): Promise<TestMember> {
  const keys = await generateDeviceKeys();
  return {
    keys,
    memberId: await memberIdOf(keys.sign.publicKey),
    deviceId: await deviceIdOf(keys.sign.publicKey),
  };
}

export interface TestProject {
  readonly project: string;
  readonly genesis: RelayManifest;
  readonly admin: TestMember;
  /** Project keys by epoch. */
  readonly keys: Map<number, Uint8Array>;
  /** Which devices may sign for which member, as peers track it. */
  readonly registry: DeviceRegistry;
}

/** A project whose first manifest lists `admin` and `others`, all able to sign from epoch 0. */
export async function newProject(
  admin?: TestMember,
  others: readonly TestMember[] = [],
): Promise<TestProject> {
  const owner = admin ?? (await newMember());
  const { project, genesis } = await createProject(
    {
      admins: [owner.deviceId],
      devices: [owner.deviceId, ...others.map((member) => member.deviceId)],
      invites: [],
    },
    owner.keys.sign,
  );
  const registry = new DeviceRegistry();
  for (const member of [owner, ...others]) {
    registry.addDevice(member.memberId, member.deviceId, 0);
  }
  return {
    project,
    genesis,
    admin: owner,
    keys: new Map([[0, await generateProjectKey()]]),
    registry,
  };
}

export async function sealTestEvent(
  project: TestProject,
  epoch: number,
  author: string,
  signer: SigningKeyPair,
  body: JsonValue,
): Promise<SealedEnvelope & { eventBytes: Uint8Array }> {
  const projectKey = project.keys.get(epoch);
  if (projectKey === undefined) {
    throw new Error(`no test key for epoch ${epoch}`);
  }
  const eventBytes = canonicalBytes(body);
  const sealed = await sealEnvelope({
    eventBytes,
    eventId: await testEventId(eventBytes),
    project: project.project,
    epoch,
    author,
    signer,
    projectKey,
  });
  return { ...sealed, eventBytes };
}

/** Opens with the given keys and registry. `overrides` replaces any input. */
export function openTestEvent(
  project: TestProject,
  envelope: unknown,
  keyRecord: unknown,
  overrides: Partial<OpenEnvelopeInput> = {},
): Promise<OpenedEnvelope> {
  return openEnvelope({
    envelope,
    keyRecord,
    project: project.project,
    projectKeyFor: (epoch) => project.keys.get(epoch),
    isAuthorDevice: (author, device, epoch) => project.registry.authorize(author, device, epoch),
    isMemberAdded: isTestMemberAdded,
    eventIdOf: testEventId,
    isRetracted: () => false,
    ...overrides,
  });
}
