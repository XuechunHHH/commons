// The Worker adapter, run locally in workerd, the open-source Workers
// runtime that `wrangler dev` uses. Nothing is deployed and no account is
// used. The test builds dist/ with scripts/build.mjs, writes a workerd
// config with a SQLite-backed Durable Object stored on local disk, and
// talks to it over WebSockets on 127.0.0.1.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createInvite,
  createNextManifest,
  type Event,
  eventId,
  eventIdText,
  formatHlc,
  openInviteBundle,
  parseEvent,
  parseInviteLink,
  type SealedEnvelope,
  sealEnvelope,
} from "@commons/core";
import {
  bucketHash,
  bucketOf,
  type ClientMessage,
  encodeMessage,
  parseRelayMessage,
  projectPath,
  type RelayMessage,
  sealForSync,
  signHello,
} from "@commons/core/sync";
import { DEFAULT_LIMITS } from "@commons/relay-core";
import {
  factEvent,
  newDevice,
  newTeam,
  sealFor,
  type TestDevice,
  type TestTeam,
  waitFor,
} from "@commons/relay-core/test-support";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const APP = fileURLToPath(new URL("..", import.meta.url));
const COMPATIBILITY_DATE = "2026-11-01";
const require = createRequire(import.meta.url);
const workerdBinary = (require("workerd") as { default: string }).default;

let dir: string;
let port: number;
let workerd: ChildProcess | undefined;
let team: TestTeam;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resolve(typeof address === "object" && address !== null ? address.port : 0),
      );
    });
  });
}

/** wrangler.toml-style variables for one workerd run. */
let vars: Record<string, string> = {};

function config(): string {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "relay", worker = .relay),
    (name = "do-disk", disk = (path = "${join(dir, "do")}", writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "relay")],
);

const relay :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "libsodium.wasm", wasm = embed "libsodium.wasm"),
  ],
  compatibilityDate = "${COMPATIBILITY_DATE}",
  bindings = [
    (name = "RELAY", durableObjectNamespace = "RelayProjectObject"),
    (name = "REGISTRY", durableObjectNamespace = "RelayRegistry"),
${Object.entries(vars)
  .map(([name, value]) => `    (name = "${name}", text = "${value}"),`)
  .join("\n")}
  ],
  durableObjectNamespaces = [
    (className = "RelayProjectObject", uniqueKey = "commons-relay-local-test", enableSql = true),
    (className = "RelayRegistry", uniqueKey = "commons-relay-local-registry", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-disk"),
);
`;
}

async function startWorkerd(): Promise<void> {
  const child = spawn(workerdBinary, ["serve", join(dir, "config.capnp"), "--experimental"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (data) => {
    output += String(data);
  });
  child.stderr?.on("data", (data) => {
    output += String(data);
  });
  workerd = child;
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(`workerd exited: ${output}`);
      }
      try {
        return (await fetch(`http://127.0.0.1:${port}/`)).ok;
      } catch {
        return false;
      }
    },
    20_000,
    "workerd to listen",
  );
}

async function stopWorkerd(): Promise<void> {
  const child = workerd;
  workerd = undefined;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    // SIGKILL, not a graceful stop: what the relay acknowledged must survive a crash.
    child.kill("SIGKILL");
    await exited;
  }
}

beforeAll(async () => {
  await promisify(execFile)(process.execPath, [join(APP, "scripts", "build.mjs")]);
  dir = await mkdtemp(join(tmpdir(), "commons-relay-worker-"));
  await copyFile(join(APP, "dist", "worker.js"), join(dir, "worker.js"));
  await copyFile(join(APP, "dist", "libsodium.wasm"), join(dir, "libsodium.wasm"));
  await mkdir(join(dir, "do"));
  port = await freePort();
  await writeFile(join(dir, "config.capnp"), config());
  await startWorkerd();
  team = await newTeam();
});

afterAll(async () => {
  await stopWorkerd();
  if (dir !== undefined) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface Client {
  readonly received: RelayMessage[];
  send(message: ClientMessage): void;
  of<T extends RelayMessage["type"]>(type: T): Extract<RelayMessage, { type: T }>[];
  close(): void;
  readonly closed: Promise<number>;
}

async function connect(project = team.project): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${projectPath(project)}`);
  const received: RelayMessage[] = [];
  ws.onmessage = (event) => received.push(parseRelayMessage(event.data));
  const closed = new Promise<number>((resolve) => {
    ws.onclose = (event) => resolve(event.code);
  });
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("could not connect"));
  });
  // A refused connection gets a reject instead of a challenge.
  await waitFor(
    () => received.some((m) => m.type === "challenge" || m.type === "reject"),
    10_000,
    "challenge",
  );
  return {
    received,
    send: (message) => ws.send(encodeMessage(message)),
    of: <T extends RelayMessage["type"]>(type: T) =>
      received.filter((m): m is Extract<RelayMessage, { type: T }> => m.type === type),
    close: () => ws.close(),
    closed,
  };
}

async function joinProject(
  client: Client,
  who: TestDevice,
  buckets: Record<string, string> = {},
  manifestVersion = 1,
) {
  const challenge = client.of("challenge")[0];
  if (challenge === undefined) {
    throw new Error("no challenge");
  }
  if (challenge.manifestVersion === 0) {
    client.send({ type: "manifest", signed: { ...team.genesis } });
  }
  const signed = await signHello(team.project, challenge.nonce, who.keys.sign);
  client.send({ type: "hello", project: team.project, manifestVersion, buckets, ...signed });
  await waitFor(
    () => client.of("need").length > 0 || client.of("reject").length > 0,
    10_000,
    "need",
  );
}

/** Seals an event as `author`, signed by `signer`'s key, as any device could. */
async function sealWith(event: Event, author: string, signer: TestDevice): Promise<SealedEnvelope> {
  return sealEnvelope({
    eventBytes: new TextEncoder().encode(eventIdText(event)),
    eventId: await eventId(event),
    project: team.project,
    epoch: 0,
    author,
    signer: signer.keys.sign,
    projectKey: team.projectKey,
  });
}

function put(client: Client, sealed: SealedEnvelope): void {
  client.send({
    type: "put",
    envelopes: [{ ...sealed.envelope }],
    keyRecords: [{ ...sealed.keyRecord }],
  });
}

describe("Cloudflare Worker adapter in local workerd", () => {
  let first: SealedEnvelope;

  it("routes a project to its Durable Object, accepts signed envelopes, and forwards them", async () => {
    const ana = await connect();
    expect(ana.of("challenge")[0]?.manifestVersion).toBe(0);
    await joinProject(ana, team.devices[0]);
    expect(ana.of("need")[0]).toEqual({ type: "need", buckets: [], via: "device" });
    const bo = await connect();
    await joinProject(bo, team.devices[1]);
    first = await sealFor(
      team,
      team.devices[0],
      factEvent(team, team.devices[0], "from the worker"),
    );
    put(ana, first);
    await waitFor(() => bo.of("put").length > 0, 10_000, "forwarded put");
    expect(ana.of("ack")[0]?.eventIds).toEqual([first.envelope.eventId]);
    expect(bo.of("put")[0]?.envelopes[0]).toEqual(first.envelope);
    expect(bo.of("put")[0]?.keyRecords[0]).toEqual(first.keyRecord);
    ana.close();
    bo.close();
  });

  it("refuses an unsigned envelope, a signer outside the manifest, and an outsider's hello", async () => {
    const ana = await connect();
    await joinProject(ana, team.devices[0]);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "x"));
    ana.send({
      type: "put",
      envelopes: [{ ...sealed.envelope, sig: "A".repeat(86) }],
      keyRecords: [],
    });
    put(ana, await sealFor(team, team.outsider, factEvent(team, team.outsider, "eve")));
    await waitFor(() => ana.of("reject").length >= 2, 10_000, "rejects");
    expect(ana.of("reject").map((r) => r.reason)).toEqual([
      "signature does not verify",
      "signer is not in the manifest",
    ]);
    const eve = await connect();
    await joinProject(eve, team.outsider);
    expect(eve.of("reject").map((r) => r.reason)).toEqual(["hello refused"]);
    ana.close();
    eve.close();
  });

  it("keeps the project across a runtime restart, and catches a device up by bucket", async () => {
    await stopWorkerd();
    await startWorkerd();
    const cy = await connect();
    expect(cy.of("challenge")[0]?.manifestVersion).toBe(1);
    await joinProject(cy, team.devices[2]);
    const bucket = bucketOf(first.envelope.author, first.envelope.eventId);
    expect(cy.of("need")[0]?.buckets).toEqual([bucket]);
    await waitFor(() => cy.of("ids").length > 0, 10_000, "ids");
    cy.send({ type: "want", eventIds: [first.envelope.eventId] });
    await waitFor(() => cy.of("put").length > 0, 10_000, "put");
    expect(cy.of("put")[0]?.envelopes[0]).toEqual(first.envelope);
    cy.close();

    const inSync = await connect();
    await joinProject(inSync, team.devices[1], {
      [bucket]: await bucketHash([first.envelope.eventId]),
    });
    expect(inSync.of("need")[0]?.buckets).toEqual([]);
    inSync.close();
  });

  it("answers nothing outside a project path", async () => {
    expect((await fetch(`http://127.0.0.1:${port}/v1/projects`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}${projectPath(team.project)}`)).status).toBe(426);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("Commons relay\n");
  });
});

/** Restarts workerd with these variables and empty storage. */
async function restartWith(next: Record<string, string>): Promise<void> {
  await stopWorkerd();
  await rm(join(dir, "do"), { recursive: true, force: true });
  await mkdir(join(dir, "do"));
  vars = next;
  await writeFile(join(dir, "config.capnp"), config());
  await startWorkerd();
}

describe("the hosted relay's abuse limits, in local workerd", () => {
  it("limits new connections per IP address, and says when to try again", async () => {
    await restartWith({ CONNECTIONS_PER_MINUTE_PER_IP: "2" });
    const first = await connect();
    const second = await connect();
    const third = await connect();
    const reject = third.of("reject")[0];
    expect(reject?.reason).toBe("relay busy");
    expect(reject?.retryAfterMs).toBeGreaterThan(0);
    expect(reject?.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(await third.closed).toBe(1013);
    expect(first.of("challenge")).toHaveLength(1);
    expect(second.of("challenge")).toHaveLength(1);
    first.close();
    second.close();
  });

  it("limits connections without a hello per IP address, and frees a place at each hello", async () => {
    await restartWith({ UNJOINED_CONNECTIONS_PER_IP: "2" });
    const first = await connect();
    const second = await connect();
    await joinProject(first, team.devices[0]);
    expect(first.of("need")).toHaveLength(1);
    // The hello freed a place: only the second connection still counts.
    const third = await connect();
    expect(third.of("challenge")).toHaveLength(1);
    const fourth = await connect();
    const reject = fourth.of("reject")[0];
    expect(reject?.reason).toBe("relay busy");
    expect(reject?.retryAfterMs).toBeGreaterThan(0);
    expect(reject?.retryAfterMs).toBeLessThanOrEqual(DEFAULT_LIMITS.helloTimeoutMs);
    expect(await fourth.closed).toBe(1013);
    for (const client of [first, second, third]) {
      client.close();
    }
  });

  it("refuses new projects past the project cap with a clear reason", async () => {
    await restartWith({ MAX_PROJECTS: "1" });
    const ana = await connect();
    await joinProject(ana, team.devices[0]);
    expect(ana.of("need")).toHaveLength(1);
    const other = await newTeam();
    const ws = await connect(other.project);
    ws.send({ type: "manifest", signed: { ...other.genesis } });
    await waitFor(() => ws.of("reject").length > 0, 10_000, "project cap");
    expect(ws.of("reject").map((r) => r.reason)).toEqual(["relay project limit reached"]);
    ana.close();
    ws.close();
  });

  it("fails closed once the daily message budget is spent, with the time until it resets", async () => {
    await restartWith({ DAILY_MESSAGES: "150" });
    const ana = await connect();
    ana.send({ type: "manifest", signed: { ...team.genesis } });
    await waitFor(() => ana.of("reject").length > 0, 10_000, "budget");
    const reject = ana.of("reject")[0];
    expect(reject?.reason).toBe("relay busy");
    expect(reject?.retryAfterMs).toBeGreaterThan(60_000);
    expect(reject?.retryAfterMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    ana.close();
  });
});

describe("invites on the Worker", () => {
  it("keeps a spent invite spent across a hard restart", async () => {
    await restartWith({});
    const ana = await connect();
    await joinProject(ana, team.devices[0]);
    const now = Date.now();
    const invite = await createInvite({
      site: "https://commons.example",
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      members: [],
      now,
    });
    ana.send({
      type: "manifest",
      signed: {
        ...(await createNextManifest(
          team.genesis,
          {
            admins: [team.devices[0].device],
            devices: team.devices.map((d) => d.device),
            invites: [invite.manifestEntry],
          },
          team.devices[0].keys.sign,
        )),
      },
    });
    ana.send({ type: "invite.put", bundle: { ...invite.bundle } });
    await waitFor(() => ana.of("invite").length > 0, 10_000, "bundle stored");
    const contents = await openInviteBundle({
      bundle: invite.bundle,
      ...(await parseInviteLink(invite.link)),
      now,
    });
    const inviteKeys = {
      ...team.devices[0],
      keys: { ...team.devices[0].keys, sign: contents.inviteKeys },
    };
    const joiner = await newDevice("dee");
    const memberAdded = parseEvent({
      v: 1,
      kind: "MemberAdded",
      project: team.project,
      author: joiner.member,
      hlc: formatHlc({ ms: now, counter: 0, member: joiner.member }),
      body: { member: joiner.member, name: "Dee" },
    });
    const sealed = await sealForSync(memberAdded, {
      project: team.project,
      epoch: 0,
      projectKey: team.projectKey,
      signer: contents.inviteKeys,
    });
    const first = await connect();
    await joinProject(first, inviteKeys);
    expect(first.of("need")[0]?.via).toBe("invite");
    put(first, sealed);
    await waitFor(() => first.of("ack").length > 0, 10_000, "invite spent");
    first.close();
    ana.close();

    await stopWorkerd();
    await startWorkerd();
    const again = await connect();
    await joinProject(again, inviteKeys);
    expect(again.of("reject").map((r) => r.reason)).toEqual(["hello refused"]);
    again.close();
  });
});

describe("the Worker's alarm, in local workerd", () => {
  it("deletes a project idle past its expiry, by its alarm and with no connection", async () => {
    await restartWith({ IDLE_EXPIRY_MS: "2000" });
    const ana = await connect();
    await joinProject(ana, team.devices[0]);
    put(ana, await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "soon gone")));
    await waitFor(() => ana.of("ack").length > 0, 10_000, "ack");
    ana.close();
    // No one connects; the alarm alone must expire it.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const later = await connect();
    expect(later.of("challenge")[0]?.manifestVersion).toBe(0);
    later.close();
  });
});

describe("device bindings on the Worker", () => {
  it("keeps a second device bound to its member across a hard restart", async () => {
    await restartWith({});
    const ana = await connect();
    await joinProject(ana, team.devices[0]);
    // ana writes as herself, so she is a real member.
    put(ana, await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "ana")));
    await waitFor(() => ana.of("ack").length > 0, 10_000, "ana's write");
    const second = await newDevice("bo2");
    ana.send({
      type: "manifest",
      signed: {
        ...(await createNextManifest(
          team.genesis,
          {
            admins: [team.devices[0].device],
            devices: [...team.devices.map((d) => d.device), second.device],
            invites: [],
          },
          team.devices[0].keys.sign,
        )),
      },
    });
    ana.close();
    // bo writes from his first device, so bo is a real member too.
    const bo = await connect();
    await joinProject(bo, team.devices[1], {}, 2);
    put(bo, await sealFor(team, team.devices[1], factEvent(team, team.devices[1], "bo")));
    await waitFor(() => bo.of("ack").length > 0, 10_000, "bo's write");
    bo.close();
    // bo2 writes first as bo, which binds it to bo.
    const bo2 = await connect();
    await joinProject(bo2, second, {}, 2);
    const asBo = factEvent(team, team.devices[1], "from bo's laptop");
    put(bo2, await sealWith(asBo, team.devices[1].member, second));
    await waitFor(() => bo2.of("ack").length > 0, 10_000, "bo2's write");
    bo2.close();

    await stopWorkerd();
    await startWorkerd();
    // After the restart bo2 is still bound to bo, so writing as ana is refused.
    const again = await connect();
    await joinProject(again, second, {}, 2);
    const asAna = factEvent(team, team.devices[0], "says ana");
    put(again, await sealWith(asAna, team.devices[0].member, second));
    await waitFor(() => again.of("reject").length > 0, 10_000, "refused");
    expect(again.of("reject").map((r) => r.reason)).toEqual(["signer is not in the manifest"]);
    again.close();
  });
});
