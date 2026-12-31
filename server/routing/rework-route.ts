// Which model does the rework of work that a review sent back. The verdict
// is a failed check, so the work moves up as a lead's own redo does
// (router.ts startOf): one level, once per failure; at the top, to another
// model there. The decision and the change of model are recorded with the
// rework run (review-chain.ts startRework, whose transaction this runs in).
//
// Where nothing moves, the work stays on its model and the run says why:
// the owner has not accepted the levels, nothing above can run, or the work
// was never routed for a role.
import { DEFAULT_LEVEL, type RolePolicy } from "../../shared/routing.ts";
import { isEffortLevel } from "../../shared/wire.ts";
import { asOwnerSaid, asSaidBefore, workSoFar } from "./work-so-far.ts";
import { levelName } from "./levels.ts";
import { keptForReview } from "./keep-reviewer.ts";
import { decide, type RouterWorld } from "./router.ts";
import type { RequestedSelection, Run } from "./runs.ts";
import type { RoutingSpine } from "./spine.ts";

export interface ReworkRoute {
  requested: RequestedSelection;
  routeDecisionId: string;
  /** Records the change on the run made for it. */
  made(rework: Run): void;
}
/** Another model for the rework, or null to stay, each with why. */
export interface ReworkAnswer {
  route: ReworkRoute | null;
  why: string;
}

const COMPONENT = "review-chain";
const stays = (why: string): ReworkAnswer => ({ route: null, why: `It stays on its model: ${why}.` });

export function routeRework(spine: Pick<RoutingSpine, "hdb" | "runs" | "routeDecisions" | "modelChanges" | "chains">, world: RouterWorld, roles: readonly RolePolicy[], work: Run): ReworkAnswer {
  const role = roles.find((candidate) => candidate.roleId === work.roleId);
  if (!role) return stays("it was not routed for a role");
  if (world.pool.groupsBy !== "owner") return stays("the owner has not accepted the levels yet");
  const was = work.routeDecisionId ? spine.routeDecisions.get(work.routeDecisionId) : null;
  const { related, approvalMode } = was?.constraints ?? {};
  const { ownerLevel, said, ...checks } = workSoFar(spine, work);
  // The next review needs a model that made none of this either.
  const chain = spine.chains.chainOfWork(work.id);
  const keep = ownerLevel ? [] : keptForReview(world, roles, { risk: chain?.risk ?? work.risk.level, makers: chain ? spine.chains.makers(chain.id) : spine.chains.makersOfRun(work.id), names: spine.chains.names });
  const decided = decide(world, {
    role,
    // A review judged the result, and judges the next one too.
    profile: { ...asOwnerSaid(asSaidBefore(was?.profile ?? {}, said), ownerLevel), judged: true },
    constraints: { ...checks, ...(related ? { related } : {}), ...(approvalMode ? { approvalMode } : {}), ...(keep.length ? { keep } : {}) },
    requestedBy: { kind: "system", component: COMPONENT },
  });
  if (!decided.ok) return stays("no other can run now");
  const { decision } = decided;
  const { instanceId, model, variant } = decision.chosen;
  const at = levelName(decision.level ?? DEFAULT_LEVEL);
  const why = decision.why ?? `It moves up to ${at}.`;
  if (!decision.concerns.includes("moved-up")) return stays(keep.length ? "the only other model that could do it is kept free to review it" : `nothing in ${at} is known to be another model, and nothing above it can run now`);
  const { frozen: _frozen, effort, ...from } = work.requested;
  if (instanceId === from.instanceId && model === from.model && variant === (from.variant ?? "")) return stays(`nothing in ${at} or above can run now`);
  const requested = { instanceId, model, ...(variant ? { variant } : {}) };
  return {
    why,
    route: {
      requested, routeDecisionId: spine.routeDecisions.record(decision).id,
      made: (rework) => {
        spine.modelChanges.append([{ scope: "run", scopeId: rework.rootRunId, from: { ...from, ...(effort !== undefined && isEffortLevel(effort) ? { effort } : {}) }, to: requested,
          source: "recovery", actor: COMPONENT, reason: why, runId: rework.id }]);
      },
    },
  };
}
