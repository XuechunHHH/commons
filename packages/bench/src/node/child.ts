// Entry point of a child process. The parent passes one Task as JSON in
// argv[2], and the child sends back one message and exits.

import { errorCode, errorMessage, runTask, type Task } from "./tasks.js";

async function main(): Promise<void> {
  const send = process.send?.bind(process);
  if (send === undefined) {
    throw new Error("child.js must run as a forked child with an IPC channel");
  }
  const task = JSON.parse(process.argv[2] ?? "null") as Task;
  try {
    const result = await runTask(task);
    send({ ok: true, result }, () => process.exit(0));
  } catch (error) {
    send({ ok: false, code: errorCode(error), message: errorMessage(error) }, () =>
      process.exit(1),
    );
  }
}

await main();
