// The hosted relay's limits, read from wrangler.toml `[vars]`. Each has a
// default sized to keep one account inside Cloudflare's free-plan daily
// quotas (see DEPLOY.md for the arithmetic). A missing or malformed value
// falls back to its default, never to "unlimited".

import { DEFAULT_LIMITS, type RelayLimits } from "@commons/relay-core";

export interface RelayWorkerConfig {
  /** Projects the relay holds at once. */
  readonly maxProjects: number;
  /** Bytes one project may store. 200 projects of 20 MB fit in the free plan's 5 GB. */
  readonly maxProjectBytes: number;
  /** New connections one IP address may open per minute. */
  readonly connectionsPerMinutePerIp: number;
  /** Connections one IP address may have open that have not sent a valid hello yet. */
  readonly unjoinedConnectionsPerIp: number;
  /** Messages one connection may send per minute, after a burst. */
  readonly messagesPerMinutePerConnection: number;
  /** Connections the whole relay accepts per UTC day. */
  readonly dailyConnections: number;
  /** Messages the whole relay accepts per UTC day. */
  readonly dailyMessages: number;
  /** Envelopes the whole relay stores per UTC day. Each costs a few row writes. */
  readonly dailyEnvelopes: number;
  /** A project idle this long is deleted, in ms. */
  readonly idleExpiryMs: number;
}

export const DEFAULT_CONFIG: RelayWorkerConfig = {
  maxProjects: 200,
  maxProjectBytes: 20 * 1024 * 1024,
  connectionsPerMinutePerIp: 30,
  unjoinedConnectionsPerIp: 8,
  messagesPerMinutePerConnection: 600,
  dailyConnections: 10_000,
  dailyMessages: 600_000,
  dailyEnvelopes: 15_000,
  idleExpiryMs: DEFAULT_LIMITS.idleExpiryMs,
};

/** The wrangler.toml variable for each setting. */
export const CONFIG_VARS: Readonly<Record<keyof RelayWorkerConfig, string>> = {
  maxProjects: "MAX_PROJECTS",
  maxProjectBytes: "MAX_PROJECT_BYTES",
  connectionsPerMinutePerIp: "CONNECTIONS_PER_MINUTE_PER_IP",
  unjoinedConnectionsPerIp: "UNJOINED_CONNECTIONS_PER_IP",
  messagesPerMinutePerConnection: "MESSAGES_PER_MINUTE_PER_CONNECTION",
  dailyConnections: "DAILY_CONNECTIONS",
  dailyMessages: "DAILY_MESSAGES",
  dailyEnvelopes: "DAILY_ENVELOPES",
  idleExpiryMs: "IDLE_EXPIRY_MS",
};

/** Reads the settings from the Worker's environment. */
export function readConfig(env: Readonly<Record<string, unknown>>): RelayWorkerConfig {
  const config: Record<string, number> = { ...DEFAULT_CONFIG };
  for (const [key, name] of Object.entries(CONFIG_VARS)) {
    const value = Number(env[name]);
    if (typeof env[name] === "string" && Number.isSafeInteger(value) && value > 0) {
      config[key] = value;
    }
  }
  return config as unknown as RelayWorkerConfig;
}

/** The per-project limits the settings imply. */
export function projectLimits(config: RelayWorkerConfig): Partial<RelayLimits> {
  return {
    maxProjectBytes: config.maxProjectBytes,
    idleExpiryMs: config.idleExpiryMs,
    connectionPerSecond: config.messagesPerMinutePerConnection / 60,
    connectionBurst: Math.min(
      DEFAULT_LIMITS.connectionBurst,
      config.messagesPerMinutePerConnection,
    ),
  };
}

/** ms from `now` to the next 00:00 UTC, when the daily budgets reset. */
export function msUntilUtcMidnight(now: number): number {
  const day = 24 * 60 * 60 * 1000;
  return day - (now % day);
}
