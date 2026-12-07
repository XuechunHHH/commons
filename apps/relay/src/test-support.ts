// A full device for sync tests: its own Relate store and Projector, sync
// store, verified manifest chain, intake, and sync client. Excluded from the
// build.

import { type Event, Projector, relateNodeStore } from "@commons/core";
import {
  EventIntake,
  ManifestChain,
  MemorySyncStore,
  membershipAuthorizer,
  type RejectReason,
  type SocketFactory,
  SyncClient,
  SyncMembership,
} from "@commons/core/sync";
import {
  factEvent,
  sealFor,
  type TestDevice,
  type TestTeam,
} from "@commons/relay-core/test-support";
import { Database } from "@relate/relate";

export interface SyncDevice {
  readonly who: TestDevice;
  readonly membership: SyncMembership | undefined;
  readonly projector: Projector;
  readonly store: MemorySyncStore;
  readonly client: SyncClient;
  /** Every event ID this device applied from sync, with the time it arrived. */
  readonly arrivals: Map<string, number>;
  write(text: string): Promise<Event>;
}

export interface SyncDeviceOptions {
  readonly relayUrl: string;
  /**
   * Rebuild membership from the event log (`SyncMembership`) instead of the
   * team's hand-filled registry.
   */
  readonly fromLog?: boolean;
  readonly socket?: SocketFactory;
  readonly reconnectInitialMs?: number;
  readonly reconnectMaxMs?: number;
  readonly heldRetryMs?: number;
  readonly outboxWindow?: number;
  /** The clock the intake uses, ms since the Unix epoch. */
  readonly now?: () => number;
  readonly onReject?: (eventId: string | null, reason: RejectReason) => void;
  readonly onRemoved?: () => void;
  /** How many times the graph throws before it applies anything, as a bug in Commons would. */
  readonly sinkFailures?: number;
  readonly onError?: (error: unknown, eventId: string | null) => void;
}

export async function syncDevice(
  team: TestTeam,
  who: TestDevice,
  options: SyncDeviceOptions,
): Promise<SyncDevice> {
  const projector = await Projector.open(relateNodeStore(Database.open(":memory:").connect()), {
    project: team.project,
    creator: team.devices[0].member,
  });
  const store = new MemorySyncStore();
  await store.appendManifest(team.genesis);
  const membership = options.fromLog
    ? await SyncMembership.open({
        project: team.project,
        chain: await store.manifests(),
        deviceKeys: who.keys,
        projectKeys: new Map([[0, team.projectKey]]),
      })
    : undefined;
  const chain =
    membership?.chain ?? (await ManifestChain.fromChain(team.project, await store.manifests()));
  let failures = options.sinkFailures ?? 0;
  const sink = {
    apply: (input: unknown) => {
      if (failures > 0) {
        failures -= 1;
        throw new TypeError("a bug in Commons");
      }
      return projector.apply(input);
    },
  };
  const intake = new EventIntake({
    project: team.project,
    creator: team.devices[0].member,
    sink,
    store,
    onError: options.onError ?? (() => {}),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(membership === undefined
      ? {
          projectKeyFor: (epoch: number) => (epoch === 0 ? team.projectKey : undefined),
          authorize: membershipAuthorizer(team.registry, chain),
        }
      : { membership }),
  });
  const arrivals = new Map<string, number>();
  const client = new SyncClient({
    relayUrl: options.relayUrl,
    project: team.project,
    signer: who.keys.sign,
    store,
    intake,
    chain,
    ...(options.socket === undefined ? {} : { socket: options.socket }),
    reconnectInitialMs: options.reconnectInitialMs ?? 50,
    reconnectMaxMs: options.reconnectMaxMs ?? 500,
    ...(options.heldRetryMs === undefined ? {} : { heldRetryMs: options.heldRetryMs }),
    ...(options.outboxWindow === undefined ? {} : { outboxWindow: options.outboxWindow }),
    ...(options.onReject === undefined ? {} : { onReject: options.onReject }),
    ...(options.onRemoved === undefined ? {} : { onRemoved: options.onRemoved }),
    onReceive: (outcomes) => {
      const now = performance.now();
      for (const outcome of outcomes) {
        if (outcome.status === "applied" && outcome.eventId !== null) {
          arrivals.set(outcome.eventId, now);
        }
      }
    },
  });
  return {
    who,
    membership,
    projector,
    store,
    client,
    arrivals,
    async write(text) {
      const event = factEvent(team, who, text);
      await client.publish(event, await sealFor(team, who, event));
      return event;
    },
  };
}

/** The 95th percentile of `values`, by the nearest-rank method. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? Number.NaN;
}
