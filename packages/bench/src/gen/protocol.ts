// Messages between the bench page and its dedicated workers.

import type { ProjectSummary } from "./generator.js";

/** Where the static server mounts each package (see src/node/static-server.ts). */
export const VENDOR_RELATE_WASM = "/vendor/relate-wasm/";
export const VENDOR_ORT = "/vendor/ort/";
export const VENDOR_TOKENIZERS = "/vendor/tokenizers/";
export const DATA_PREFIX = "/data/";

export type WorkerRequest =
  | { step: "write"; store: string; seed: number; events: number }
  | { step: "reopen"; store: string; summary: ProjectSummary }
  | { step: "lockProbe"; store: string }
  /** Frees every store this worker opened, as a clean shutdown would. */
  | { step: "close" }
  | { step: "rlImport"; rlFile: string; exportFile: string; expected: GraphCounts }
  | { step: "embed"; model: string; revision: string };

export interface GraphCounts {
  nodes: number;
  relationships: number;
}

export type WorkerReply = { ok: true; result: unknown } | { ok: false; error: string };

/** The JSON a Node.js store exports for the logical import. */
export interface GraphExport {
  nodes: Array<{
    label: string;
    eid: string;
    props: Record<string, unknown>;
    vectors: Record<string, number[]>;
  }>;
  relationships: Array<{
    type: string;
    startLabel: string;
    start: string;
    endLabel: string;
    end: string;
    props: Record<string, unknown>;
  }>;
}
