// The machine and versions a result was measured on. Hardware only: no user
// names, host names, or paths.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export interface Machine {
  platform: string;
  osRelease: string;
  arch: string;
  cpu: string;
  cores: number;
  memoryGiB: number;
  node: string;
}

export function machine(): Machine {
  const cpuList = cpus();
  return {
    platform: platform(),
    osRelease: release(),
    arch: arch(),
    cpu: cpuList[0]?.model ?? "unknown",
    cores: cpuList.length,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    node: process.version,
  };
}

/**
 * The folder of an installed package. Some packages don't export their
 * package.json, so walk up from the resolved entry point to find it.
 */
export function packageDir(name: string): string {
  let dir = dirname(require.resolve(name));
  while (dir !== dirname(dir)) {
    const path = join(dir, "package.json");
    if (existsSync(path)) {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "name" in parsed &&
        parsed.name === name
      ) {
        return dir;
      }
    }
    dir = dirname(dir);
  }
  throw new Error(`cannot find the folder of ${name}`);
}

export function packageVersion(name: string): string {
  const parsed: unknown = JSON.parse(readFileSync(join(packageDir(name), "package.json"), "utf8"));
  if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
    return String(parsed.version);
  }
  return "unknown";
}

export function rssMiB(): number {
  return Math.round(process.memoryUsage.rss() / 2 ** 20);
}
