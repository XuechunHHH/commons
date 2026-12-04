// Shared setup for the crypto tests. Excluded from the build.

import { blake2b256, toBase64Url } from "./bytes.js";
import { type CanonicalValue, canonicalBytes } from "./canonical.js";
import {
  type Envelope,
  type KeyRecord,
  type Opened,
  openEnvelope,
  sealEnvelope,
} from "./envelope.js";
import {
  type DeviceKeys,
  deviceIdOf,
  generateDeviceKeys,
  generateProjectId,
  generateProjectKey,
  memberIdOf,
  type SigningKeyPair,
} from "./keys.js";

/** Stands in for LLD-02's event ID: a hash of the canonical event bytes. */
export async function testEventId(bytes: Uint8Array): Promise<string> {
  return `ev-${await toBase64Url(await blake2b256(bytes))}`;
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
  readonly keys: Map<number, Uint8Array>;
}

export async function newProject(): Promise<TestProject> {
  return { project: await generateProjectId(), keys: new Map([[0, await generateProjectKey()]]) };
}

export async function sealTestEvent(
  project: TestProject,
  epoch: number,
  author: string,
  signer: SigningKeyPair,
  body: CanonicalValue,
): Promise<{ envelope: Envelope; keyRecord: KeyRecord; eventBytes: Uint8Array }> {
  const projectKey = project.keys.get(epoch);
  if (projectKey === undefined) {
    throw new Error(`no test key for epoch ${epoch}`);
  }
  const eventBytes = canonicalBytes(body);
  const eventId = await testEventId(eventBytes);
  const sealed = await sealEnvelope({
    eventBytes,
    eventId,
    project: project.project,
    epoch,
    author,
    signer,
    projectKey,
  });
  return { ...sealed, eventBytes };
}

/** Opens with the given keys, trusting any device listed for the author. */
export function openTestEvent(
  project: string,
  keys: ReadonlyMap<number, Uint8Array>,
  devicesByAuthor: ReadonlyMap<string, readonly string[]>,
  envelope: unknown,
  keyRecord: unknown,
): Promise<Opened> {
  return openEnvelope({
    envelope,
    keyRecord,
    project,
    projectKeyForEpoch: (epoch) => keys.get(epoch),
    isAuthorDevice: (author, device) => devicesByAuthor.get(author)?.includes(device) ?? false,
    eventIdOf: testEventId,
  });
}
