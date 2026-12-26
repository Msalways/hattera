// What Hattera knows about checking a piece of work, for choosing its level
// (router.ts): whether something other than the model will judge the result,
// asked when the work is handed out, and whether something did find it
// wrong, asked when it is handed out again.
import { DEFAULT_LEVEL, type Level, type PoolEntry, type RolePolicy } from "../../shared/routing.ts";
import { noGate } from "../workspaces/check-state.ts";
import { askedComponent } from "../workspaces/delegated.ts";
import type { DelegateRequest } from "./delegate.ts";
import { policyFor } from "./lead-routing.ts";
import { failedACheck, readMatchFacts } from "./match-record.ts";
import { notKnown, sameModel } from "./model-identity.ts";
import { reviewRoleOf } from "./review-chain.ts";
import { usableRoleBots, type RoleBotRefusal } from "./role-target.ts";
import type { RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import type { RoutingSpine } from "./spine.ts";

/** Whether the outcome record says that the run's result failed a check, and
 * the level its work was at. What the worker said of itself is no check. */
export function failedCheckOf(spine: Pick<RoutingSpine, "hdb" | "routeDecisions">, run: Run): { level: Level } | null {
  if (!failedACheck(run, readMatchFacts(spine.hdb.db))) return null;
  return { level: (run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId)?.level : null) ?? DEFAULT_LEVEL };
}

/** Whether something other than the model will judge the result, as far as it
 * is known when the work is handed out: a test command of the project's that
 * Hattera runs on what the run writes; or a review that the role's policy
 * asks for at this risk, by a bot the lead may use, on a model known to be
 * another one than each that could take the work. A slice of a review group
 * is reviewed only when the lead asks for it, so that does not count. */
export function willBeJudged(spine: Pick<RoutingSpine, "workspaces" | "projects">, request: Pick<DelegateRequest, "role" | "toBotId" | "workspace" | "reviewGroup" | "risk" | "difficulty">,
  world: Pick<RouterWorld, "pool">, roles: readonly RolePolicy[], leadId: string, refusal: RoleBotRefusal): boolean {
  if (!request.difficulty) return false;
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
  const takers = world.pool.groups[request.difficulty].flatMap((key) => usable.filter((entry) => entry.instanceId === key.instanceId && entry.model === key.model && entry.variant === key.variant));
  return takers.length > 0 && takers.every((taker) => usable.some((other) => sameModel(model(other), model(taker)) === "no"));
}
