// What Hattera knows about checking a piece of work, for choosing its level
// (router.ts): whether something other than the model will judge the result,
// asked when the work is handed out, and whether something did find it
// wrong, asked when it is handed out again.
import { DEFAULT_LEVEL, LEVELS, type Level, type PoolEntry, type RolePolicy } from "../../shared/routing.ts";
import { noGate } from "../workspaces/check-state.ts";
import { askedComponent } from "../workspaces/delegated.ts";
import { evidenceOf, failedModelOf, type DelegateRequest } from "./delegate.ts";
import { policyFor, resolvePick } from "./lead-routing.ts";
import { failedACheck, readMatchFacts } from "./match-record.ts";
import { notKnown, sameModel } from "./model-identity.ts";
import { reviewRoleOf } from "./review-chain.ts";
import { usableRoleBots, type RoleBotRefusal } from "./role-target.ts";
import type { RouteConstraints, RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import type { RoutingSpine } from "./spine.ts";

/** What the router is told of earlier runs of the same work. */
export type WorkSoFar = Pick<RouteConstraints, "evidence" | "failed" | "reached">;

const strength = (level: Level) => LEVELS.indexOf(level);

/** The runs of one piece of work, oldest first: this one, those it redoes and
 * those that redo it (a lead's redo, a rework, a retry on another model). */
function sameWork(spine: Pick<RoutingSpine, "runs">, run: Run): Run[] {
  const all = spine.runs.list({ rootRunId: run.rootRunId });
  const work = new Set([run.id]);
  for (let before = 0; before !== work.size;) {
    before = work.size;
    for (const one of all) {
      if (one.previousRunId === null) continue;
      if (work.has(one.previousRunId)) work.add(one.id);
      else if (work.has(one.id)) work.add(one.previousRunId);
    }
  }
  return all.filter((one) => work.has(one.id)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/** What the checks of this work say so far, by the outcome record and never
 * by a worker's word: the newest failure that has not moved the work yet, by
 * the run that failed it; every model that failed one; and the level earlier
 * failures took the work to, which a run that ended for another reason does
 * not lose. */
export function workSoFar(spine: Pick<RoutingSpine, "hdb" | "runs" | "routeDecisions">, run: Run): WorkSoFar {
  const facts = readMatchFacts(spine.hdb.db);
  const sentBack = spine.hdb.db.prepare("SELECT 1 FROM review_runs WHERE reviewed_run_id = ? AND step = 'review' AND outcome IN ('rework', 'blocked') LIMIT 1");
  const work = sameWork(spine, run).map((one) => ({ run: one, decision: one.routeDecisionId ? spine.routeDecisions.get(one.routeDecisionId) : null }));
  const levelOf = (item: (typeof work)[number]) => item.decision?.level ?? DEFAULT_LEVEL;
  const moved = work.filter(({ decision }) => decision?.constraints.evidence?.failed || decision?.constraints.reached).map(levelOf);
  const reached = moved.sort((a, b) => strength(a) - strength(b))[0];
  const failures = work.filter((item) => failedACheck(item.run, facts, sentBack.get(item.run.id) !== undefined));
  // One that failed below the level the work has reached has moved it already.
  const newest = failures.filter((item) => reached === undefined || strength(levelOf(item)) <= strength(reached)).at(-1);
  return {
    ...(newest ? { evidence: evidenceOf(newest.run, levelOf(newest)) } : {}),
    ...(failures.length ? { failed: failures.map((item) => failedModelOf(item.run)) } : {}),
    ...(reached ? { reached } : {}),
  };
}

/** Whether something other than the model will judge the result, as far as it
 * is known when the work is handed out: a test command of the project's that
 * Hattera runs on what the run writes; or a review that the role's policy
 * asks for at this risk, by a bot the lead may use, on a model known to be
 * another one than each that could take the work. A slice of a review group
 * is reviewed only when the lead asks for it, so that does not count. */
export function willBeJudged(spine: Pick<RoutingSpine, "workspaces" | "projects">, request: Pick<DelegateRequest, "role" | "toBotId" | "workspace" | "reviewGroup" | "risk" | "difficulty" | "selection">,
  world: Pick<RouterWorld, "pool">, roles: readonly RolePolicy[], leadId: string, refusal: RoleBotRefusal): boolean {
  const policy = policyFor({ ...(request.role ? { role: request.role } : {}), ...(request.toBotId ? { botId: request.toBotId } : {}) }, roles);
  if (!policy.ok || !policy.value) return false;
  const role = policy.value;
  const component = request.workspace && !("purpose" in request.workspace && request.workspace.purpose === "review") ? askedComponent(spine, request.workspace) : null;
  const writes = role.writerClass !== "reader" && component !== null;
  const commands = component ? spine.projects.get(component.projectId)?.components.find((found) => found.componentId === component.componentId)?.commands ?? [] : [];
  if (writes && noGate(commands, ["test"]) === null) return true;
  const { review } = role.assurance[request.risk ?? "normal"];
  const reviewer = reviewRoleOf(roles);
  if (request.reviewGroup || review === "off" || (review === "lasting" && !writes) || !reviewer || !usableRoleBots(reviewer, leadId, refusal).usable.length) return false;
  const usable = world.pool.entries.filter((entry) => entry.usable);
  const model = (entry: PoolEntry) => entry.identity ?? notKnown("not-recorded");
  const picked = request.selection ? resolvePick(world.pool, request.selection) : null;
  const keys = picked?.ok ? [picked.value] : world.pool.groups[request.difficulty ?? role.level ?? DEFAULT_LEVEL];
  const takers = keys.flatMap((key) => usable.filter((entry) => entry.instanceId === key.instanceId && entry.model === key.model && entry.variant === key.variant));
  return takers.length > 0 && takers.every((taker) => usable.some((other) => sameModel(model(other), model(taker)) === "no"));
}
