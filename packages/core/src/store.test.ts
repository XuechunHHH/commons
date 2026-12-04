import { Database } from "@relate/relate";
import { describe, expect, it } from "vitest";
import { GraphStoreError, relateNodeStore } from "./store.js";
import { wasmMemoryStore } from "./test-support.js";

describe("relateNodeStore", () => {
  it("commits the work of a transaction together", async () => {
    const store = relateNodeStore(Database.open(":memory:").connect());
    await store.transaction(async (run) => {
      await run("CREATE (:T {id: $id})", { id: "a" });
      await run("CREATE (:T {id: $id})", { id: "b" });
    });
    expect(await store.run("MATCH (t:T) RETURN t.id AS id ORDER BY id")).toEqual([
      { id: "a" },
      { id: "b" },
    ]);
  });

  it("rolls back every statement when the work throws", async () => {
    const store = relateNodeStore(Database.open(":memory:").connect());
    await expect(
      store.transaction(async (run) => {
        await run("CREATE (:T {id: 'a'})");
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(await store.run("MATCH (t:T) RETURN count(t) AS n")).toEqual([{ n: 0 }]);
  });
});

describe("relateNodeStore errors", () => {
  type Calls = string[];

  // A connection whose commit and rollback can fail, to test the error paths.
  function fakeConnection(calls: Calls, fail: { commit?: boolean; rollback?: boolean }) {
    return {
      query(cypher: string) {
        calls.push(cypher);
        return { rows: [] };
      },
      begin() {
        calls.push("begin");
      },
      commit() {
        calls.push("commit");
        if (fail.commit) {
          throw new Error("write conflict");
        }
      },
      rollback() {
        calls.push("rollback");
        if (fail.rollback) {
          throw new Error("connection lost");
        }
      },
    };
  }

  it("wraps an engine error in GraphStoreError, keeping it as the cause", async () => {
    const store = relateNodeStore(Database.open(":memory:").connect());
    const error = await store.run("RETURN 1/0").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GraphStoreError);
    expect((error as GraphStoreError).cause).toBeInstanceOf(Error);
  });

  it("rolls back when the commit fails", async () => {
    const calls: Calls = [];
    const store = relateNodeStore(fakeConnection(calls, { commit: true }));
    await expect(store.transaction(async (run) => run("CREATE (:T)"))).rejects.toThrow(
      GraphStoreError,
    );
    expect(calls).toEqual(["begin", "CREATE (:T)", "commit", "rollback"]);
  });

  it("keeps the original error as the cause when the rollback fails too", async () => {
    const calls: Calls = [];
    const store = relateNodeStore(fakeConnection(calls, { rollback: true }));
    const original = new Error("the work failed");
    const error = await store
      .transaction(async () => {
        throw original;
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GraphStoreError);
    expect((error as GraphStoreError).cause).toBe(original);
    expect((error as GraphStoreError).message).toContain("the work failed");
  });

  it("runs one call at a time, so a run waits for a transaction to end", async () => {
    const calls: Calls = [];
    const store = relateNodeStore(fakeConnection(calls, {}));
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transaction = store.transaction(async (run) => {
      await run("FIRST");
      await gate;
      await run("SECOND");
    });
    const outside = store.run("OUTSIDE");
    await Promise.resolve();
    release();
    await Promise.all([transaction, outside]);
    expect(calls).toEqual(["begin", "FIRST", "SECOND", "commit", "OUTSIDE"]);
  });
});

describe("relateWasmStore", () => {
  it("passes parameters and returns rows", async () => {
    const store = wasmMemoryStore();
    await store.run("CREATE (:T {id: $id, tags: $tags})", { id: "a", tags: ["x", "y"] });
    expect(await store.run("MATCH (t:T) RETURN t.id AS id, t.tags AS tags")).toEqual([
      { id: "a", tags: ["x", "y"] },
    ]);
  });

  it("throws the engine's error instead of returning it", async () => {
    const store = wasmMemoryStore();
    await expect(store.run("RETURN 1/0")).rejects.toBeInstanceOf(GraphStoreError);
  });
});
