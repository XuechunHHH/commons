// An in-memory fake of the OPFS directory API, for the OPFS plugin's tests in
// Node.js. Excluded from the build. It follows the browser's behavior the
// plugin relies on: a missing entry throws a "NotFoundError", and a writable
// commits its bytes only on close.

import type { OpfsDirectoryHandle, OpfsFileHandle, OpfsWritable } from "./opfs.js";

const notFound = (name: string) =>
  Object.assign(new Error(`${name} was not found`), { name: "NotFoundError" });

class FakeFile implements OpfsFileHandle {
  bytes = new Uint8Array();

  async getFile() {
    const copy = this.bytes.slice();
    return { size: copy.length, arrayBuffer: async () => copy.buffer };
  }

  async createWritable(): Promise<OpfsWritable> {
    let pending = new Uint8Array();
    return {
      write: async (data) => {
        const next = new Uint8Array(pending.length + data.length);
        next.set(pending);
        next.set(data, pending.length);
        pending = next;
      },
      close: async () => {
        this.bytes = pending;
      },
      abort: async () => {},
    };
  }
}

/** A fake OPFS directory. `extraNames` lets a test plant entries the plugin must skip. */
export class FakeOpfsDirectory implements OpfsDirectoryHandle {
  readonly #entries = new Map<string, FakeFile | FakeOpfsDirectory>();

  async getDirectoryHandle(name: string, options: { create?: boolean } = {}) {
    const entry = this.#entries.get(name);
    if (entry instanceof FakeOpfsDirectory) {
      return entry;
    }
    if (entry !== undefined) {
      throw Object.assign(new Error(`${name} is a file`), { name: "TypeMismatchError" });
    }
    if (!options.create) {
      throw notFound(name);
    }
    const created = new FakeOpfsDirectory();
    this.#entries.set(name, created);
    return created;
  }

  async getFileHandle(name: string, options: { create?: boolean } = {}) {
    const entry = this.#entries.get(name);
    if (entry instanceof FakeFile) {
      return entry;
    }
    if (entry !== undefined) {
      throw Object.assign(new Error(`${name} is a folder`), { name: "TypeMismatchError" });
    }
    if (!options.create) {
      throw notFound(name);
    }
    const created = new FakeFile();
    this.#entries.set(name, created);
    return created;
  }

  async removeEntry(name: string) {
    if (!this.#entries.delete(name)) {
      throw notFound(name);
    }
  }

  async *entries(): AsyncIterable<[string, { kind: "file" | "directory" }]> {
    for (const [name, entry] of [...this.#entries]) {
      yield [name, { kind: entry instanceof FakeOpfsDirectory ? "directory" : "file" }];
    }
  }
}
