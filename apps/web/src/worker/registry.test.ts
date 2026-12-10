// The OPFS registry tells a missing project list from an unreadable one, and
// passes any other read error through, so a failing read never looks like a
// new device.

import { describe, expect, it } from "vitest";
import {
  defaultMyName,
  emptyRegistry,
  opfsRegistry,
  REGISTRY_ASIDE_FILE,
  REGISTRY_FILE,
  RegistryCorruptError,
  type RegistryDirectory,
  withDefaultName,
} from "./registry";

function domError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

// A directory of text files in memory. `failRead` makes every read throw that error.
function fakeDirectory(files: Record<string, string>, failRead?: Error): RegistryDirectory {
  return {
    async getFileHandle(name, options) {
      if (!(name in files) && options?.create !== true) {
        throw domError("NotFoundError");
      }
      return {
        async getFile() {
          if (failRead !== undefined) {
            throw failRead;
          }
          return { text: async () => files[name] ?? "" };
        },
        async createWritable() {
          let text = "";
          return {
            write: async (data: string) => {
              text += data;
            },
            close: async () => {
              files[name] = text;
            },
          };
        },
      };
    },
  };
}

describe("the OPFS registry", () => {
  it("is undefined only when no list was ever saved", async () => {
    expect(await opfsRegistry(fakeDirectory({})).load()).toBeUndefined();
  });

  it("reads back what it saved", async () => {
    const files: Record<string, string> = {};
    const registry = opfsRegistry(fakeDirectory(files));
    const data = { ...emptyRegistry(), myName: "Ana" };
    await registry.save(data);
    expect(await registry.load()).toEqual(data);
  });

  it("throws RegistryCorruptError for a file that isn't JSON, or isn't a registry", async () => {
    await expect(
      opfsRegistry(fakeDirectory({ [REGISTRY_FILE]: "{not json" })).load(),
    ).rejects.toBeInstanceOf(RegistryCorruptError);
    await expect(
      opfsRegistry(fakeDirectory({ [REGISTRY_FILE]: '{"version":1}' })).load(),
    ).rejects.toBeInstanceOf(RegistryCorruptError);
  });

  it("passes any other read error through", async () => {
    const failure = domError("NotReadableError");
    await expect(
      opfsRegistry(fakeDirectory({ [REGISTRY_FILE]: "{}" }, failure)).load(),
    ).rejects.toBe(failure);
  });

  it("sets an unreadable list aside before a rebuilt one replaces it", async () => {
    const files: Record<string, string> = { [REGISTRY_FILE]: "{broken" };
    const registry = opfsRegistry(fakeDirectory(files));
    await registry.setAside?.();
    expect(files[REGISTRY_ASIDE_FILE]).toBe("{broken");
  });
});

describe("the starting name", () => {
  it("is Commons-user- and four digits, and an old You becomes one", () => {
    expect(defaultMyName(() => 0)).toBe("Commons-user-1000");
    expect(defaultMyName(() => 0.9999)).toBe("Commons-user-9999");
    expect(emptyRegistry().myName).toMatch(/^Commons-user-\d{4}$/);
    expect(withDefaultName({ ...emptyRegistry(), myName: "You" }, () => 0.5).myName).toBe(
      "Commons-user-5500",
    );
    expect(withDefaultName({ ...emptyRegistry(), myName: "Ana" }).myName).toBe("Ana");
  });
});
