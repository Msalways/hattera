// Whether something other than the model will judge a piece of work, asked when
// it is handed out: only then may it go below normal (router.ts). What its
// checks said afterwards is work-so-far.ts.
import type { RolePolicy } from "../../shared/routing.ts";
import { noGate } from "../workspaces/check-state.ts";
import { askedComponent } from "../workspaces/delegated.ts";
import type { DelegateRequest } from "./delegate.ts";
import { policyFor } from "./lead-routing.ts";
import { reviewRoleOf } from "./review-chain.ts";
import { usableRoleBots, type RoleBotRefusal } from "./role-target.ts";
import type { RoutingSpine } from "./spine.ts";

/** Whether something other than the model will judge the result, as far as it
 * is known when the work is handed out: a test command of the project's that
 * Hattera runs on what the run writes; or a review that the role's policy
 * asks for at this risk, by a bot the lead may use other than the one that
 * takes the work. A slice of a review group
 * is reviewed only when the lead asks for it, so that does not count. */
export function willBeJudged(spine: Pick<RoutingSpine, "workspaces" | "projects">, request: Pick<DelegateRequest, "role" | "toBotId" | "workspace" | "reviewGroup" | "risk">,
  roles: readonly RolePolicy[], leadId: string, refusal: RoleBotRefusal): boolean {
  const policy = policyFor({ ...(request.role ? { role: request.role } : {}), ...(request.toBotId ? { botId: request.toBotId } : {}) }, roles);
  if (!policy.ok) return false;
  const role = policy.value;
  const component = request.workspace && !("purpose" in request.workspace && request.workspace.purpose === "review") ? askedComponent(spine, request.workspace) : null;
  const writes = role?.writerClass !== "reader" && component !== null;
  const commands = component ? spine.projects.get(component.projectId)?.components.find((found) => found.componentId === component.componentId)?.commands ?? [] : [];
  if (writes && noGate(commands, ["test"]) === null) return true;
  // A run outside any role writes, and no policy asks for its review.
  if (!role) return false;
  const { review } = role.assurance[request.risk ?? "normal"];
  const reviewer = reviewRoleOf(roles);
  if (request.reviewGroup || review === "off" || (review === "lasting" && !writes) || !reviewer) return false;
  const reviewers = usableRoleBots(reviewer, leadId, refusal).usable;
  const doers = request.toBotId ? [request.toBotId] : role.bots;
  return reviewers.length > 0 && doers.every((doer) => reviewers.some((botId) => botId !== doer));
}
