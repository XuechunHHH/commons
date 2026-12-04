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
