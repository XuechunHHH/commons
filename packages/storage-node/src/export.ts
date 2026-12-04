// Export of a project's `.rl` file, which holds its event log and graph.

import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";

/**
 * Copies the live `.rl` file at `livePath` to `destination`, and refuses to
 * overwrite an existing file. Checkpoint the open database first, so every
 * committed write is in the file. Import the copy with `importProject` from
 * @commons/core/snapshots.
 */
export async function exportRlFile(livePath: string, destination: string): Promise<void> {
  await copyFile(livePath, destination, constants.COPYFILE_EXCL);
}
