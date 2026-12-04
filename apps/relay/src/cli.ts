#!/usr/bin/env node
// `commons-relay`: runs the relay for development, tests, and self-hosting.
//
//   commons-relay [--host 127.0.0.1] [--port 8787] [--data ./relay-data]
//
// It binds 127.0.0.1 unless --host names another address, and then prints a
// warning, because the relay becomes reachable from other machines.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_HOST, DEFAULT_PORT, isLoopback, startRelay } from "./server.js";

export interface RelayCliOptions {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string | undefined;
}

export const USAGE = "usage: commons-relay [--host 127.0.0.1] [--port 8787] [--data <folder>]";

/** Reads the command line. Throws with a message for the person on a bad value. */
export function parseRelayArgs(argv: readonly string[]): RelayCliOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      host: { type: "string" },
      port: { type: "string" },
      data: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("--port must be a number from 0 to 65535");
  }
  return { host: values.host ?? DEFAULT_HOST, port, dataDir: values.data };
}

/** The warning printed when the relay listens beyond this machine, or undefined. */
export function exposureWarning(host: string): string | undefined {
  if (isLoopback(host)) {
    return undefined;
  }
  return (
    `Warning: the relay is listening on ${host}, so other machines can reach it. ` +
    "It holds only ciphertext and accepts only envelopes signed by project members, " +
    "but anyone who can reach it can open connections. Use 127.0.0.1 unless you mean this."
  );
}

export async function main(argv: readonly string[]): Promise<void> {
  let options: RelayCliOptions;
  try {
    options = parseRelayArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const warning = exposureWarning(options.host);
  if (warning !== undefined) {
    console.error(warning);
  }
  const relay = await startRelay({
    host: options.host,
    port: options.port,
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
  });
  console.log(`Commons relay listening on ${relay.url}`);
  const stop = () => {
    void relay.close().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(script)) {
  void main(process.argv.slice(2));
}
