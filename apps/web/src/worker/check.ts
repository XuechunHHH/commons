// The `check` query for the web app's screens (LLD-14): core's `check` on
// the project's Relate store, with each flag's decision as the screens show
// it. The daemon's MCP tool `check` runs the same query, so agents and the
// app see one list.

import type { GraphStore, Projector } from "@commons/core";
import type { CheckFlagView, CheckView } from "../shared/protocol";
import type { ProjectGraph } from "./project";

// TEMP(LLD-14 core): a copy of core's section 2 contract and a stand-in for
// core's `check(store, input)` from `@commons/core/tools`, until it lands.
// The stand-in reads through the Projector and flags only `changed`: a
// current decision BASED_ON an imported item updated after the decision.
type CheckKind = CheckFlagView["kind"];
type CheckFlag = {
  kind: CheckKind;
  decision: { id: string; choice: string; at: string; author: string; agent: string | null };
  reason: string;
  evidence: null | {
    id: string;
    label: string;
    used: string | null;
    now: string | null;
    changedAt: string | null;
    url: string | null;
  };
};
type CheckResult = { flags: CheckFlag[]; decisions: number; ms: number };

const SYSTEM_NAMES: Record<string, string> = { github: "GitHub", notion: "Notion" };

async function tempCheck(
  projector: Projector,
  input: { decision?: string; task?: string; at?: number },
): Promise<CheckResult> {
  const started = Date.now();
  const items = new Map((await projector.sourceItems()).map((item) => [item.id, item]));
  const current = (await projector.decisions()).filter(
    (decision) =>
      decision.current && (input.decision === undefined || decision.id === input.decision),
  );
  const flags: CheckFlag[] = [];
  for (const decision of current) {
    for (const id of decision.basedOnSources) {
      const item = items.get(id);
      const updated = item === undefined ? Number.NaN : Date.parse(String(item.updatedAt));
      if (item === undefined || !(updated > decision.at)) {
        continue;
      }
      const number = item.externalId.match(/#(\d+)$/)?.[1];
      const name = `${SYSTEM_NAMES[item.system] ?? item.system}${number === undefined ? "" : ` #${number}`}`;
      flags.push({
        kind: "changed",
        decision: {
          id: decision.id,
          choice: decision.choice,
          at: new Date(decision.at).toISOString(),
          author: decision.author,
          agent: null,
        },
        reason: `Rests on ${name}, which changed after the decision.`,
        evidence: {
          id: item.id,
          label: `${name}: ${item.title}`,
          used: null,
          now: item.excerpt ?? null,
          changedAt: new Date(updated).toISOString(),
          url: item.url,
        },
      });
    }
  }
  return { flags, decisions: current.length, ms: Date.now() - started };
}
// END TEMP

/** Core's `check` on the project, as the screens show it, in core's order: newest first. */
export async function checkView(
  project: { store: GraphStore; projector: Projector },
  graph: ProjectGraph,
  input: { decision?: string } = {},
): Promise<CheckView> {
  // TEMP(LLD-14 core): becomes `check(project.store, ...)`.
  const result = await tempCheck(
    project.projector,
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
