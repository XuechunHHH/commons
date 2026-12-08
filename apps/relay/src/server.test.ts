// The Node relay's listener and command line, and its folder storage.

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientMessage, projectPath } from "@commons/core/sync";
import { RelayProject } from "@commons/relay-core";
import {
  factEvent,
  failSecondUploadWrite,
  newTeam,
  rawClient,
  sealFor,
  waitFor,
} from "@commons/relay-core/test-support";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { exposureWarning, parseRelayArgs } from "./cli.js";
import { FolderProjectStorage } from "./folder-storage.js";
import { DEFAULT_HOST, type RunningRelay, startRelay } from "./server.js";

const dirs: string[] = [];
const relays: RunningRelay[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "commons-relay-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const relay of relays.splice(0)) {
    await relay.close();
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("listener", () => {
  it("binds 127.0.0.1 unless --host is given", async () => {
    expect(parseRelayArgs([])).toEqual({ host: DEFAULT_HOST, port: 8787, dataDir: undefined });
    expect(DEFAULT_HOST).toBe("127.0.0.1");
    const relay = await startRelay({ port: 0 });
    relays.push(relay);
    expect(relay.host).toBe("127.0.0.1");
    expect(relay.url).toBe(`ws://127.0.0.1:${relay.port}`);
  });

  it("takes --host, and warns for any address beyond this machine", () => {
    expect(parseRelayArgs(["--host", "0.0.0.0", "--port", "9000"])).toEqual({
      host: "0.0.0.0",
      port: 9000,
      dataDir: undefined,
    });
    expect(exposureWarning("127.0.0.1")).toBeUndefined();
    expect(exposureWarning("::1")).toBeUndefined();
    expect(exposureWarning("localhost")).toBeUndefined();
    expect(exposureWarning("0.0.0.0")).toMatch(/^Warning: the relay is listening on 0\.0\.0\.0/);
    expect(exposureWarning("192.168.1.20")).toMatch(/other machines can reach it/);
    expect(() => parseRelayArgs(["--port", "x"])).toThrow(/--port/);
    expect(() => parseRelayArgs(["--list"])).toThrow();
  });

  it("refuses an upgrade outside a project path and lists nothing", async () => {
    const relay = await startRelay({ port: 0 });
    relays.push(relay);
    const refused = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`${relay.url}/v1/projects`);
      ws.on("error", (error) => resolve(error.message));
      ws.on("open", () => resolve("open"));
    });
    expect(refused).toMatch(/404/);
    const index = await fetch(`http://127.0.0.1:${relay.port}/v1/projects`);
    expect(index.status).toBe(404);
  });

  it("sends a challenge on a project path", async () => {
    const relay = await startRelay({ port: 0 });
    relays.push(relay);
    const team = await newTeam();
    const first = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${relay.url}${projectPath(team.project)}`);
      ws.on("message", (data) => {
        resolve(data.toString());
        ws.close();
      });
      ws.on("error", reject);
    });
    expect(JSON.parse(first)).toMatchObject({ type: "challenge", manifestVersion: 0 });
  });
});

describe("folder storage", () => {
  it("keeps the chain, envelopes, key records, spent invites, and tombstones across a restart", async () => {
    const dir = await tempDir();
    const team = await newTeam();
    const relay = await RelayProject.open(
      team.project,
      new FolderProjectStorage(dir, team.project),
    );
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    await client.hello(team.devices[0]);
    const kept = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "kept"));
    const retracted = await sealFor(
      team,
      team.devices[0],
      factEvent(team, team.devices[0], "gone"),
    );
    for (const sealed of [kept, retracted]) {
      await client.send({
        type: "put",
        envelopes: [{ ...sealed.envelope }],
        keyRecords: [{ ...sealed.keyRecord }],
      });
    }
    await client.send({ type: "retract", eventIds: [retracted.envelope.eventId] });

    const storage = new FolderProjectStorage(dir, team.project);
    const reopened = await RelayProject.open(team.project, storage);
    expect(reopened.manifestVersion).toBe(1);
    expect(reopened.eventCount).toBe(2);
    expect(await reopened.bucketHashes()).toEqual(await relay.bucketHashes());
    const stored = await storage.getEnvelope(kept.envelope.eventId);
    expect(stored?.envelope).toEqual(kept.envelope);
    expect(await storage.getKeyRecord(stored?.hash as string)).toEqual(kept.keyRecord);
    expect(await storage.isRetracted(retracted.envelope.eventId)).toBe(true);
    const gone = await storage.getEnvelope(retracted.envelope.eventId);
    expect(await storage.getKeyRecord(gone?.hash as string)).toBeUndefined();
  });

  it("stores the key record before the envelope, so a torn upload leaves no envelope without one", async () => {
    const dir = await tempDir();
    const team = await newTeam();
    const relay = await RelayProject.open(
      team.project,
      failSecondUploadWrite(new FolderProjectStorage(dir, team.project)),
    );
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    await client.hello(team.devices[0]);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "a"));
    const put: ClientMessage = {
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    };
    await client.send(put);
    expect(client.of("reject").map((message) => message.reason)).toEqual(["relay error"]);

    const storage = new FolderProjectStorage(dir, team.project);
    expect(await storage.getEnvelope(sealed.envelope.eventId)).toBeUndefined();
    const reopened = await RelayProject.open(team.project, storage);
    expect(reopened.eventCount).toBe(0);
    const again = await rawClient(reopened);
    await again.hello(team.devices[0]);
    await again.send(put);
    expect(again.of("ack")).toHaveLength(1);
    const stored = await storage.getEnvelope(sealed.envelope.eventId);
    expect(await storage.getKeyRecord(stored?.hash as string)).toEqual(sealed.keyRecord);
  });

  it("treats a torn file as missing and skips files still being written", async () => {
    const dir = await tempDir();
    const team = await newTeam();
    const storage = new FolderProjectStorage(dir, team.project);
    const relay = await RelayProject.open(team.project, storage);
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    await client.hello(team.devices[0]);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "kept"));
    await client.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    const stored = await storage.getEnvelope(sealed.envelope.eventId);
    // A crash mid-write: a torn key record, and a temporary envelope left behind.
    await writeFile(join(dir, team.project, "keyrecords", `${stored?.hash}.json`), '{"v":1,"ev');
    const leftover = `${"b".repeat(64)}.${team.devices[0].member}.json.tmp`;
    await writeFile(join(dir, team.project, "envelopes", leftover), "{");
    const reopened = new FolderProjectStorage(dir, team.project);
    const snapshot = await reopened.load();
    expect(snapshot.events).toEqual([
      { eventId: sealed.envelope.eventId, author: team.devices[0].member },
    ]);
    expect(await reopened.getKeyRecord(stored?.hash as string)).toBeUndefined();
  });

  it("fails closed on a corrupt spent list or manifest, and drops an envelope that does not read back", async () => {
    const dir = await tempDir();
    const team = await newTeam();
    const storage = new FolderProjectStorage(dir, team.project);
    const relay = await RelayProject.open(team.project, storage);
    const client = await rawClient(relay);
    await client.send({ type: "manifest", signed: { ...team.genesis } });
    await client.hello(team.devices[0]);
    const sealed = await sealFor(team, team.devices[0], factEvent(team, team.devices[0], "lost"));
    await client.send({
      type: "put",
      envelopes: [{ ...sealed.envelope }],
      keyRecords: [{ ...sealed.keyRecord }],
    });
    await storage.writeSpentInvites([]);
    const project = join(dir, team.project);

    // A power loss leaves the envelope's file empty after its rename.
    const envelopeFile = `${sealed.envelope.eventId}.${team.devices[0].member}.json`;
    await writeFile(join(project, "envelopes", envelopeFile), "");
    const reopened = await RelayProject.open(
      team.project,
      new FolderProjectStorage(dir, team.project),
    );
    expect(reopened.eventCount).toBe(0);
    expect(await readdir(join(project, "envelopes"))).toEqual([]);

    // A corrupt spent list must not load as "nothing spent".
    await writeFile(join(project, "spent.json"), '[{"key":');
    await expect(new FolderProjectStorage(dir, team.project).load()).rejects.toThrow(/corrupt/);
    await writeFile(join(project, "spent.json"), "[]");

    // Nor may a corrupt manifest.
    const [first] = await readdir(join(project, "manifests"));
    await writeFile(join(project, "manifests", first as string), "{");
    await expect(new FolderProjectStorage(dir, team.project).load()).rejects.toThrow(/corrupt/);
  });

  it("keeps device bindings across a reopen, keeps the first, and fails closed on a corrupt file", async () => {
    const dir = await tempDir();
    const team = await newTeam();
    const storage = new FolderProjectStorage(dir, team.project);
    await storage.bindDevice(team.devices[1].device, team.devices[1].member);
    await storage.bindDevice(team.devices[1].device, team.devices[0].member);
    const reopened = new FolderProjectStorage(dir, team.project);
    expect([...(await reopened.deviceAuthors())]).toEqual([
      [team.devices[1].device, team.devices[1].member],
    ]);
    await writeFile(join(dir, team.project, "devices.json"), '{"a":1}');
    await expect(new FolderProjectStorage(dir, team.project).deviceAuthors()).rejects.toThrow(
      /corrupt/,
    );
    await writeFile(join(dir, team.project, "devices.json"), "{");
    await expect(new FolderProjectStorage(dir, team.project).deviceAuthors()).rejects.toThrow(
      /corrupt/,
    );
  });

  it("does not open a project the sweep finds still active", async () => {
    const dir = await tempDir();
    const team = await newTeam();
    await mkdir(join(dir, team.project), { recursive: true });
    await writeFile(join(dir, team.project, "active.json"), JSON.stringify({ at: Date.now() }));
    // No manifests: opening it would fail, so a sweep that opened it would count nothing either way.
    expect(await FolderProjectStorage.lastActive(dir, team.project)).toBeGreaterThan(0);
    const relay = await startRelay({ port: 0, dataDir: dir });
    relays.push(relay);
    expect(await relay.sweep()).toBe(0);
    expect(await relay.project(team.project)).toBeUndefined();
  });

  it("refuses names that are not IDs, so no input leaves the project folder", async () => {
    const dir = await tempDir();
    expect(() => new FolderProjectStorage(dir, "../escape")).toThrow(/project ID/);
    const team = await newTeam();
    const storage = new FolderProjectStorage(dir, team.project);
    await expect(storage.getBundle("../../etc/passwd")).rejects.toThrow(/bundle ID/);
    await expect(storage.isRetracted("../x")).rejects.toThrow(/event ID/);
  });

  it("expires a project idle for 30 days and deletes its folder", async () => {
    const dir = await tempDir();
    let now = Date.now();
    const relay = await startRelay({ port: 0, dataDir: dir, now: () => now });
    relays.push(relay);
    const team = await newTeam();
    const ws = new WebSocket(`${relay.url}${projectPath(team.project)}`);
    await new Promise((resolve) => ws.once("message", resolve));
    ws.send(JSON.stringify({ type: "manifest", signed: { ...team.genesis } }));
    await waitFor(
      async () => (await readdir(dir)).includes(team.project) && (await relay.sweep()) === 0,
      5_000,
      "project folder",
    );
    await waitFor(
      async () => (await readdir(join(dir, team.project))).includes("active.json"),
      5_000,
      "activity time",
    );
    ws.close();
    expect(await relay.sweep()).toBe(0);
    now += 30 * 24 * 60 * 60 * 1000;
    expect(await relay.sweep()).toBe(1);
    expect(await readdir(dir)).toEqual([]);
  });
});
