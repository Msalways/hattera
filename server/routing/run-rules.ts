// Benchmark fix F2c: who a routed room ask's turn reads the owner's standing
// rules as. A delegated run's rules ride its knowledge envelope
// (knowledge/envelope.ts buildEnvelope); a lead's routed ask in a room
// starts a room_turn run instead, whose turn text is the room's own, so the
// runtime puts the same rules section (buildRunRules, the same reader and
// receipt) at the head of that turn, read as the run named here.
import type { RetrievalRun } from "../knowledge/retrieve.ts";
import { WORKER_ROLE } from "../knowledge/pinned.ts";
import type { RoomAsks } from "./room-asks.ts";
import type { RouteDecisionStore } from "./route-decisions.ts";
import type { RunStore } from "./runs.ts";

/** The run a routed room ask's turn reads its rules as: the room run, in
 * the role the ask was routed for (its route decision), else a worker's
 * (least privilege, 0077); the audience is the room's people; the project
 * the run's own, which a room run has none of, so only the owner's rules
 * for all work apply. */
export function roomAskRulesRun(stores: { runs: Pick<RunStore, "get" | "project">; roomAsks: Pick<RoomAsks, "get">; routeDecisions: Pick<RouteDecisionStore, "get"> },
  input: { runId: string; askNodeId: string; botId: string; audience: readonly string[]; asOf: number }): RetrievalRun {
  const run = stores.runs.get(input.runId);
  const ask = stores.roomAsks.get(input.askNodeId);
  const decision = ask?.routeDecisionId ? stores.routeDecisions.get(ask.routeDecisionId) : null;
  const project = stores.runs.project(input.runId);
  return {
    kind: "run", id: input.runId, role: run?.roleId ?? decision?.roleId ?? WORKER_ROLE, botId: input.botId, audience: input.audience,
    ...(project ? { project } : {}), asOf: input.asOf,
  };
}
