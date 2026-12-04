// Runs one Task in a forked child with a time limit. A timeout, a crash, or
// running out of memory becomes a result instead of an exception.

import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Task } from "./tasks.js";

const CHILD_ENTRY = fileURLToPath(new URL("./child.js", import.meta.url));
const STDERR_TAIL_CHARS = 2_000;

export type ChildOutcome =
  | { status: "ok"; elapsedMs: number; result: unknown }
  | { status: "failed"; elapsedMs: number; code: string; message: string }
  | { status: "timeout"; elapsedMs: number; limitMs: number }
  | {
      status: "crashed";
      elapsedMs: number;
      exitCode: number | null;
      signal: string | null;
      stderrTail: string;
    };

export function runChild(task: Task, options: { limitMs: number }): Promise<ChildOutcome> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  return new Promise((resolve) => {
    const child = fork(CHILD_ENTRY, [JSON.stringify(task)], {
      stdio: ["ignore", "inherit", "pipe", "ipc"],
    });
    let stderr = "";
    let outcome: ChildOutcome | undefined;
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
      process.stderr.write(chunk);
    });
    const timer = setTimeout(() => {
      outcome = { status: "timeout", elapsedMs: elapsed(), limitMs: options.limitMs };
      child.kill("SIGKILL");
    }, options.limitMs);
    child.on("message", (message: unknown) => {
      const reply = message as
        | { ok: true; result: unknown }
        | { ok: false; code: string; message: string };
      outcome = reply.ok
        ? { status: "ok", elapsedMs: elapsed(), result: reply.result }
        : { status: "failed", elapsedMs: elapsed(), code: reply.code, message: reply.message };
    });
    child.on("exit", (exitCode, signal) => {
      clearTimeout(timer);
      resolve(
        outcome ?? {
          status: "crashed",
          elapsedMs: elapsed(),
          exitCode,
          signal,
          stderrTail: stderr,
        },
      );
    });
  });
}
