// Which model does the rework of work that a review sent back, and whether it
// goes on in the chat the work was done in. The model that did the work fixes
// it first, once, in its own chat. When that fix fails a check too, the work
// moves up as a lead's own redo does (router.ts afterFailures): one level; at
// the top, to another model there. The decision and the change of model are
// recorded with the rework run (review-chain.ts startRework, whose
// transaction this runs in).
//
// Where nothing moves, the work stays on its model and the run says why:
// the owner has not accepted the levels, nothing above can run, or the work
// was never routed for a role.
import { DEFAULT_LEVEL, type RolePolicy } from "../../shared/routing.ts";
import { isEffortLevel } from "../../shared/wire.ts";
import { asOwnerSaid, asSaidBefore, workSoFar } from "./work-so-far.ts";
import { levelName } from "./levels.ts";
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
  /** The model that did the work fixes it for the first time: it goes on in
   * the chat it did it in. A second try starts a new one, since going on
   * from there failed. */
  ownFix: boolean;
  why: string;
}

const COMPONENT = "review-chain";

export function routeRework(spine: Pick<RoutingSpine, "hdb" | "runs" | "routeDecisions" | "modelChanges">, world: RouterWorld, roles: readonly RolePolicy[], work: Run): ReworkAnswer {
  const { ownerLevel, said, stands: _stands, ...checks } = workSoFar(spine, work);
  const ownFix = checks.fix !== undefined;
  const stays = (why: string): ReworkAnswer => ({ route: null, ownFix, why: `It stays on its model: ${why}.` });
  const role = roles.find((candidate) => candidate.roleId === work.roleId);
  if (!role) return stays("it was not routed for a role");
  if (world.pool.groupsBy !== "owner") return stays("the owner has not accepted the levels yet");
  const was = work.routeDecisionId ? spine.routeDecisions.get(work.routeDecisionId) : null;
  const { related, approvalMode } = was?.constraints ?? {};
  const decided = decide(world, {
    role,
    // A review judged the result, and judges the next one too.
    profile: { ...asOwnerSaid(asSaidBefore(was?.profile ?? {}, said), ownerLevel), judged: true },
    constraints: { ...checks, ...(related ? { related } : {}), ...(approvalMode ? { approvalMode } : {}) },
    requestedBy: { kind: "system", component: COMPONENT },
  });
  if (!decided.ok) return stays("no other can run now");
  const { decision } = decided;
  const { instanceId, model, variant } = decision.chosen;
  const at = levelName(decision.level ?? DEFAULT_LEVEL);
  const why = decision.why ?? `It moves up to ${at}.`;
  const { frozen: _frozen, effort, ...from } = work.requested;
  const same = instanceId === from.instanceId && model === from.model && variant === (from.variant ?? "");
  if (ownFix && same) return stays("the model that did the work fixes it first");
  if (!ownFix && !decision.concerns.includes("moved-up")) return stays(`nothing in ${at} is known to be another model, and nothing above it can run now`);
  if (same) return stays(`nothing in ${at} or above can run now`);
  const requested = { instanceId, model, ...(variant ? { variant } : {}) };
  return {
    why, ownFix: false,
    route: {
      requested, routeDecisionId: spine.routeDecisions.record(decision).id,
      made: (rework) => {
        spine.modelChanges.append([{ scope: "run", scopeId: rework.rootRunId, from: { ...from, ...(effort !== undefined && isEffortLevel(effort) ? { effort } : {}) }, to: requested,
          source: "recovery", actor: COMPONENT, reason: why, runId: rework.id }]);
      },
    },
  };
}
