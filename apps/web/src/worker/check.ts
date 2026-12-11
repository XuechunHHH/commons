// The `check` query for the web app's screens (LLD-14): core's `check` on
// the project's Relate store, with each flag's decision as the screens show
// it. The daemon's MCP tool `check` runs the same query, so agents and the
// app see one list.

import type { GraphStore } from "@commons/core";
import { check } from "@commons/core/tools";
import type { CheckFlagView, CheckView } from "../shared/protocol";
import type { ProjectGraph } from "./project";

/** Core's `check` on the project, as the screens show it, in core's order: newest first. */
export async function checkView(
  store: GraphStore,
  graph: ProjectGraph,
  input: { decision?: string } = {},
): Promise<CheckView> {
  const result = await check(
    store,
    input.decision === undefined ? {} : { decision: input.decision },
  );
  const flags = result.flags.flatMap((flag): CheckFlagView[] => {
    const decision = graph.decisions.get(flag.decision.id);
    if (decision === undefined) {
      return [];
    }
    const changedAt =
      flag.evidence?.changedAt === null || flag.evidence?.changedAt === undefined
        ? null
        : Date.parse(flag.evidence.changedAt);
    return [
      {
        kind: flag.kind,
        decision,
        reason: flag.reason,
        evidence:
          flag.evidence === null
            ? null
            : {
                ...flag.evidence,
                changedAt: changedAt === null || Number.isNaN(changedAt) ? null : changedAt,
              },
      },
    ];
  });
  return { flags, decisions: result.decisions };
}
