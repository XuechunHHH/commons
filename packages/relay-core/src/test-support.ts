// Helpers for relay tests: a project with three member devices and an
// outsider, events sealed for sync, an in-memory link between a sync client
// and a relay, and a raw client that speaks the protocol by hand. Excluded
// from the build. apps/relay and apps/relay-worker use it in their tests.

import {
  createProject,
  type DeviceKeys,
  DeviceRegistry,
  deviceIdOf,
  type Event,
  formatHlc,
  generateDeviceKeys,
  generateProjectKey,
  memberIdOf,
  parseEvent,
  type RelayManifest,
  type SealedEnvelope,
} from "@commons/core";
import {
  CLOSE_CODES,
  type ClientMessage,
  encodeMessage,
  parseRelayMessage,
  type RelayMessage,
  type SocketFactory,
  type SyncSocket,
  sealForSync,
  signHello,
} from "@commons/core/sync";
import type { RelayProject, Session } from "./project.js";
import type { ProjectStorage } from "./storage.js";

export interface TestDevice {
  readonly name: string;
  readonly keys: DeviceKeys;
  readonly member: string;
  readonly device: string;
}

export interface TestTeam {
  readonly project: string;
  readonly genesis: RelayManifest;
  readonly projectKey: Uint8Array;
  /** The admin, and two more members. All three are devices in the first manifest. */
  readonly devices: readonly [TestDevice, TestDevice, TestDevice];
  /** A key that is in no manifest. */
  readonly outsider: TestDevice;
  readonly registry: DeviceRegistry;
}

export async function newDevice(name: string): Promise<TestDevice> {
  const keys = await generateDeviceKeys();
  return {
    name,
    keys,
    member: await memberIdOf(keys.sign.publicKey),
    device: await deviceIdOf(keys.sign.publicKey),
  };
}

export async function newTeam(): Promise<TestTeam> {
  const devices = [await newDevice("ana"), await newDevice("bo"), await newDevice("cy")] as const;
  const { project, genesis } = await createProject(
    { admins: [devices[0].device], devices: devices.map((d) => d.device), invites: [] },
    devices[0].keys.sign,
  );
  const registry = new DeviceRegistry();
  for (const device of devices) {
    registry.addDevice(device.member, device.device, 0);
  }
  return {
    project,
    genesis,
    projectKey: await generateProjectKey(),
    devices,
    outsider: await newDevice("eve"),
    registry,
  };
}

let counter = 0;

/** A valid project fact by `device`'s member, with a fresh clock value. */
export function factEvent(
  team: TestTeam,
  device: TestDevice,
  text: string,
  ms = Date.now(),
): Event {
  counter = (counter + 1) % 900_000;
  return parseEvent({
    v: 1,
    kind: "FactAdded",
    project: team.project,
    author: device.member,
    hlc: formatHlc({ ms, counter, member: device.member }),
    body: { text, sources: [{ kind: "other", ref: "test" }], scope: "project" },
  });
}

export function sealFor(team: TestTeam, device: TestDevice, event: Event): Promise<SealedEnvelope> {
  return sealForSync(event, {
    project: team.project,
    epoch: 0,
    projectKey: team.projectKey,
    signer: device.keys.sign,
  });
}

/** Waits until `check` returns true, polling every 5 ms, or throws after `timeoutMs`. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  what = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * A `SocketFactory` that connects a sync client straight to `relay` in the
 * same process, with each message delivered on a later task as over a
 * network. `offline()` makes every new connection fail at once.
 */
export function memoryLink(relay: RelayProject): {
  factory: SocketFactory;
  offline(value: boolean): void;
  dropAll(): void;
} {
  let isOffline = false;
  const open = new Set<() => void>();
  const factory: SocketFactory = () => {
    let session: Session | undefined;
    let closed = false;
    const socket: SyncSocket = {
      readyState: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data: string) {
        if (!closed && session !== undefined) {
          const target = session;
          setTimeout(() => void relay.message(target, data), 0);
        }
      },
      close() {
        shut();
      },
    };
    const shut = (code: number = CLOSE_CODES.normal) => {
      if (closed) {
        return;
      }
      closed = true;
      (socket as { readyState: number }).readyState = 3;
      open.delete(shut);
      if (session !== undefined) {
        relay.disconnect(session);
      }
      setTimeout(() => socket.onclose?.({ code }), 0);
    };
    open.add(shut);
    setTimeout(async () => {
      if (isOffline) {
        shut();
        return;
      }
      (socket as { readyState: number }).readyState = 1;
      socket.onopen?.({});
      session = await relay.connect({
        send: (text) => {
          if (!closed) {
            setTimeout(() => {
              if (!closed) {
                socket.onmessage?.({ data: text });
              }
            }, 0);
          }
        },
        // Like a WebSocket, messages sent before the close arrive before it.
        close: (code) => setTimeout(() => shut(code), 0),
      });
      if (session === undefined) {
        shut();
      }
    }, 0);
    return socket;
  };
  return {
    factory,
    offline(value) {
      isOffline = value;
    },
    dropAll() {
      for (const shut of [...open]) {
        shut();
      }
    },
  };
}

/** A client that speaks the protocol by hand, to test what the relay refuses. */
export interface RawClient {
  readonly received: RelayMessage[];
  readonly session: Session;
  closed: { code: number; reason: string } | undefined;
  send(message: ClientMessage | string): Promise<void>;
  /** The messages of one type received so far. */
  of<T extends RelayMessage["type"]>(type: T): Extract<RelayMessage, { type: T }>[];
  /** Signs the challenge and sends `hello`. */
  /** `manifestVersion` defaults to the relay's own, as an up-to-date device would send. */
  hello(
    signer: TestDevice,
    buckets?: Record<string, string>,
    manifestVersion?: number,
  ): Promise<void>;
}

export async function rawClient(relay: RelayProject): Promise<RawClient> {
  const received: RelayMessage[] = [];
  const client = {
    received,
    closed: undefined as { code: number; reason: string } | undefined,
  };
  const session = await relay.connect({
    send: (text) => received.push(parseRelayMessage(text)),
    close: (code, reason) => {
      client.closed = { code, reason };
    },
  });
  if (session === undefined) {
    throw new Error("the relay refused the connection");
  }
  const raw: RawClient = Object.assign(client, {
    session,
    send: (message: ClientMessage | string) =>
      relay.message(session, typeof message === "string" ? message : encodeMessage(message)),
    of: <T extends RelayMessage["type"]>(type: T) =>
      received.filter(
        (message): message is Extract<RelayMessage, { type: T }> => message.type === type,
      ),
    hello: async (
      signer: TestDevice,
      buckets: Record<string, string> = {},
      manifestVersion = relay.manifestVersion,
    ) => {
      const challenge = received.find((message) => message.type === "challenge");
      if (challenge?.type !== "challenge") {
        throw new Error("no challenge");
      }
      const { device, sig } = await signHello(relay.project, challenge.nonce, signer.keys.sign);
      await raw.send({
        type: "hello",
        project: relay.project,
        device,
        manifestVersion,
        buckets,
        sig,
      });
    },
  });
  return raw;
}

/**
 * Wraps a storage so the second write of the first upload, envelope or key
 * record, throws, as a crash between the two would leave it.
 */
export function failSecondUploadWrite<T extends ProjectStorage>(storage: T): T {
  let writes = 0;
  return new Proxy(storage, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      if (key !== "putEnvelope" && key !== "putKeyRecord") {
        return value.bind(target);
      }
      return (...args: unknown[]) => {
        writes += 1;
        if (writes === 2) {
          return Promise.reject(new Error("torn write"));
        }
        return value.apply(target, args);
      };
    },
  });
}
