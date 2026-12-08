// GitHub imports in the worker (LLD-10): `importGitHub` connects a repo and
// writes its items through the event writer, a second import writes none,
// the token stays in the secret store and goes only to the API's origin,
// a classic token is refused, Cancel stops an import, and Remove keeps
// what was imported.

import { InMemorySecretStore } from "@commons/core";
import { GITHUB_API_ORIGIN } from "@commons/core/sources/github";
import { describe, expect, it } from "vitest";
import { SAMPLE_ID } from "../shared/sample";
import { fakeGitHub, REPO } from "../test/github";
import { githubTokenSecret } from "./sources";
import { startTestService } from "./test-support";

const TOKEN =
  "github_pat_11FAKE0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345";

describe("GitHub imports in the worker", () => {
  it("imports a public repo once, and a second import writes nothing", async () => {
    const github = fakeGitHub();
    const { service, registry, notices } = await startTestService({ github });
    const before = (await service.handle("header", { project: SAMPLE_ID })).eventCount;
    const first = await service.handle("importGitHub", {
      project: SAMPLE_ID,
      repoUrl: `https://github.com/${REPO}`,
      token: null,
    });
    expect(first).toMatchObject({ repo: REPO, hasToken: false, running: false });
    expect(first.lastImport).toMatchObject({ written: 2, stopped: null });
    expect(first.lastImport?.writtenByType).toMatchObject({ issue: 1, milestone: 1 });
    expect((await service.handle("header", { project: SAMPLE_ID })).eventCount).toBe(before + 2);
    expect(github.seen.every(({ authorization }) => authorization === null)).toBe(true);
    // Progress went to the page, then an end.
    const progress = notices.filter((notice) => notice.kind === "source");
    expect(progress.at(-1)).toEqual({
      kind: "source",
      project: SAMPLE_ID,
      repo: REPO,
      progress: null,
    });
    expect(progress.length).toBeGreaterThan(2);
    // The cursor is on this device, in the registry.
    const record = (await registry.load())?.projects.find((project) => project.id === SAMPLE_ID);
    expect(record?.sources?.[0]?.cursor?.issuesSince).toBe("2026-12-01T10:00:00Z");

    const again = await service.handle("importGitHub", {
      project: SAMPLE_ID,
      repoUrl: REPO,
      token: null,
    });
    expect(again.lastImport).toMatchObject({ written: 0, unchanged: 2 });
    expect((await service.handle("header", { project: SAMPLE_ID })).eventCount).toBe(before + 2);
    expect(await service.handle("sources", { project: SAMPLE_ID })).toHaveLength(1);
  });

  it("keeps the token in the secret store only, and sends it only to the API", async () => {
    const github = fakeGitHub();
    const secrets = new InMemorySecretStore();
    const { service, registry, notices } = await startTestService({ github, secrets });
    const connected = await service.handle("importGitHub", {
      project: SAMPLE_ID,
      repoUrl: `https://github.com/${REPO}`,
      token: TOKEN,
    });
    expect(connected.hasToken).toBe(true);
    expect(new TextDecoder().decode(await secrets.get(githubTokenSecret(SAMPLE_ID, REPO)))).toBe(
      TOKEN,
    );
    expect(github.seen.length).toBeGreaterThan(0);
    for (const request of github.seen) {
      expect(new URL(request.url).origin).toBe(GITHUB_API_ORIGIN);
      expect(request.authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(JSON.stringify(await registry.load())).not.toContain(TOKEN);
    expect(JSON.stringify(notices)).not.toContain(TOKEN);
    expect(JSON.stringify(await service.handle("sources", { project: SAMPLE_ID }))).not.toContain(
      TOKEN,
    );
    // Remove forgets the token and the connection, and keeps the items.
    const events = (await service.handle("header", { project: SAMPLE_ID })).eventCount;
    expect(await service.handle("removeSource", { project: SAMPLE_ID, repo: REPO })).toEqual([]);
    expect(await secrets.get(githubTokenSecret(SAMPLE_ID, REPO))).toBeUndefined();
    expect((await service.handle("header", { project: SAMPLE_ID })).eventCount).toBe(events);
  });

  it("refuses a classic token, and saves nothing", async () => {
    const github = fakeGitHub();
    const secrets = new InMemorySecretStore();
    const { service } = await startTestService({ github, secrets });
    await expect(
      service.handle("importGitHub", {
        project: SAMPLE_ID,
        repoUrl: REPO,
        token: `ghp_${"a".repeat(36)}`,
      }),
    ).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("classic") });
    await expect(
      service.handle("importGitHub", {
        project: SAMPLE_ID,
        repoUrl: "https://gitlab.com/a/b",
        token: null,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(github.seen).toEqual([]);
    expect(await secrets.get(githubTokenSecret(SAMPLE_ID, REPO))).toBeUndefined();
    expect(await service.handle("sources", { project: SAMPLE_ID })).toEqual([]);
  });

  it("stops an import on Cancel", async () => {
    const github = fakeGitHub({ hang: true });
    const { service } = await startTestService({ github });
    const running = service.handle("importGitHub", {
      project: SAMPLE_ID,
      repoUrl: REPO,
      token: null,
    });
    await expect.poll(() => github.seen.length).toBeGreaterThan(0);
    expect((await service.handle("sources", { project: SAMPLE_ID }))[0]?.running).toBe(true);
    await expect(
      service.handle("importGitHub", { project: SAMPLE_ID, repoUrl: REPO, token: null }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await service.handle("cancelSourceImport", { project: SAMPLE_ID, repo: REPO })).toEqual({
      cancelled: true,
    });
    const ended = await running;
    expect(ended.lastImport?.stopped).toEqual({
      reason: "cancelled",
      message: "The import was cancelled.",
    });
    expect(ended.running).toBe(false);
  });
});
