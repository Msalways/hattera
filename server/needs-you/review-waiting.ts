// Needs you for reviews that wait on the owner (reviewer lookup plan 4.3):
// one blocking item per waiting reason only the owner can end
// (review-chain.ts OWNER_WAITS), while any review chain waits for it. Today
// that is `no_reviewer`: no bot of the verifier role can review for the
// chain's lead.
//
// The item is derived from the stored chains (their `waiting_reason`,
// 0084), never written: it cannot be spent, expire or be missed after a
// restart, and it leaves when no chain waits for that reason. It says how
// many runs are held, and lists the bots that would be usable if bound
// (role-target.ts usableRoleBots, per waiting chain's lead: so never that
// lead itself, nor a bot it cannot reach, a hidden one or one gone), each
// with, as information only, how many runs of the role its leads gave it
// (review chain steps not counted) and whether it did the held work. No
// bot is preselected; one that did held work is listed last. For each bot
// it also says what binding it changes besides reviews, checked against
// today's roles by the rules that read bindings:
// - its own chats route by the role it serves with the cheapest default
//   tier (session-models.ts sessionRoleFor);
// - a bot that serves roles may delegate only if one of them may
//   (roles.ts servedRolesDelegationRefusal);
// - a delegation that names only the bot routes as the one role it serves
//   (lead-routing.ts policyFor), or needs a role when it serves several.
// Bind (POST /api/routing/roles/:roleId/bots) is the owner's add-only edit.
// The runtime marks this source changed on every chain write
// (routing/spine.ts onReviewChainsChanged), on a role edit and on a bot's
// change.
import { settingsPath } from "../../shared/app-paths.ts";
import { NEEDS_YOU_REVIEW_WAITS, type NeedsYouReviewer, type NeedsYouReviewWait } from "../../shared/api/needs-you.ts";
import type { RolePolicy } from "../../shared/routing.ts";
import { policyFor } from "../routing/lead-routing.ts";
import { usableRoleBots, type RoleBotRefusal } from "../routing/role-target.ts";
import { reviewRoleOf } from "../routing/review-chain.ts";
import { servedRolesDelegationRefusal } from "../routing/roles.ts";
import type { Run } from "../routing/runs.ts";
import { sessionRoleFor } from "../routing/session-models.ts";
import type { RoutingSpine } from "../routing/spine.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";

export const REVIEWS_SOURCE = "reviews";

/** One chain that waits, as the item needs it. */
export interface WaitingChainFacts {
  chainId: string;
  createdAt: number;
  /** The lead whose work it holds. */
  requesterBotId: string;
  /** Runs whose work it holds for review (a group chain covers several). */
  held: number;
  /** Bots that did the work it holds (the executor or covered runs, and
   * their reworks). */
  heldWorkBots: readonly string[];
}

/** Everything one reason's item is built from. */
export interface ReviewWaitingFacts {
  reason: NeedsYouReviewWait;
  /** Oldest first. */
  chains: readonly WaitingChainFacts[];
  /** The role binding would add a bot to (verifier). */
  role: RolePolicy;
  roles: readonly RolePolicy[];
  /** The pool's tiers, cheapest first. */
  tiers: readonly string[];
  /** Every bot there is, in the order the owner sees them. */
  bots: readonly string[];
  /** The refusal usableRoleBots applies for this requester. */
  refusal(requesterBotId: string): RoleBotRefusal;
  /** Runs of the role `leadBotId` gave `botId`, chain steps not counted. */
  delegations(leadBotId: string, botId: string): number;
}

/** What binding `botId` to `role` also changes (NeedsYouReviewer.binding). */
export function bindingEffects(role: RolePolicy, roles: readonly RolePolicy[], tiers: readonly string[], botId: string): NeedsYouReviewer["binding"] {
  const after = roles.map((found) => (found.roleId === role.roleId ? { ...found, bots: [...found.bots, botId] } : found));
  const before = { session: sessionRoleFor(botId, roles, tiers), delegates: servedRolesDelegationRefusal(roles, botId) === null, botIdOnly: policyFor({ botId }, roles) };
  const now = { session: sessionRoleFor(botId, after, tiers), delegates: servedRolesDelegationRefusal(after, botId) === null, botIdOnly: policyFor({ botId }, after) };
  const binding: NeedsYouReviewer["binding"] = {};
  if (now.session.ok && now.session.value.roleId === role.roleId && (!before.session.ok || before.session.value.roleId !== role.roleId)) {
    binding.sessionRole = { from: before.session.ok ? before.session.value.roleId : "", tier: role.defaultTier };
  }
  if (before.delegates && !now.delegates) binding.stopsDelegating = true;
  const routedBefore = before.botIdOnly.ok ? before.botIdOnly.value?.roleId ?? null : null;
  const routedNow = now.botIdOnly.ok ? now.botIdOnly.value?.roleId ?? null : null;
  if (routedNow === role.roleId && routedBefore !== role.roleId) binding.botIdOnly = "as_role";
  else if (routedNow === null && routedBefore !== null) binding.botIdOnly = "needs_role";
  return binding;
}

/** The item for one reason, or null when no chain waits for it. */
export function reviewWaitingItem(facts: ReviewWaitingFacts): NeedsYouOpen | null {
  const { chains, role } = facts;
  if (!chains.length) return null;
  const leads = [...new Set(chains.map((chain) => chain.requesterBotId))];
  // Would be usable if bound: not bound yet, and usable for some waiting
  // chain's lead by the same rule a review start applies.
  const bound = new Set(role.bots);
  const unbound = facts.bots.filter((botId) => !bound.has(botId));
  const usable = new Set(leads.flatMap((lead) => usableRoleBots({ bots: unbound }, lead, facts.refusal(lead)).usable));
  const heldBy = new Set(chains.flatMap((chain) => chain.heldWorkBots));
  const bots: NeedsYouReviewer[] = unbound.filter((botId) => usable.has(botId)).map((botId) => ({
    botId,
    delegations: leads.reduce((sum, lead) => sum + facts.delegations(lead, botId), 0),
    didHeldWork: heldBy.has(botId),
    binding: bindingEffects(role, facts.roles, facts.tiers, botId),
  }));
  // No bot preselected; one that did the held work goes last (a stable sort
  // keeps the owner's order otherwise).
  bots.sort((a, b) => Number(a.didHeldWork) - Number(b.didHeldWork));
  return {
    id: `${REVIEWS_SOURCE}:${facts.reason}`,
    kind: "review_waiting",
    where: null,
    review: { reason: facts.reason, roleId: role.roleId, tier: role.defaultTier, held: chains.reduce((sum, chain) => sum + chain.held, 0), chains: chains.length, bots },
    link: settingsPath("routing"),
    createdAt: chains[0]!.createdAt,
    mode: "both",
    blocking: true,
    durable: true,
  };
}

/** Each reason's facts as the spine stores them: the waiting chains, with
 * their leads, held runs and the bots that did that work; the delegations
 * of the reviewing role each lead gave (chain steps not counted). `bots`
 * and `refusal` are the runtime's: every bot, and usableRoleBots' refusal
 * per requester. */
export function spineReviewWaitingFacts(spine: Pick<RoutingSpine, "chains" | "runs" | "pool">, input: {
  roles: readonly RolePolicy[];
  bots: readonly string[];
  refusal(requesterBotId: string): RoleBotRefusal;
}): ReviewWaitingFacts[] {
  const role = reviewRoleOf(input.roles);
  if (!role) return [];
  return NEEDS_YOU_REVIEW_WAITS.map((reason) => ({
    reason,
    chains: spine.chains.waitingFor(reason).flatMap((chain) => {
      const anchor = spine.runs.get(spine.chains.anchorOf(chain));
      if (!anchor?.requester) return [];
      const held = spine.chains.heldRuns(chain).map((runId) => spine.runs.get(runId)).filter((run): run is Run => run !== null);
      return [{
        chainId: chain.id, createdAt: chain.createdAt, requesterBotId: anchor.requester.botId,
        held: chain.groupId ? spine.chains.covered(chain.id).length : 1,
        heldWorkBots: [...new Set(held.map((run) => run.botId).filter((botId): botId is string => botId !== null))],
      }];
    }),
    role, roles: input.roles, tiers: spine.pool.tiers(), bots: input.bots, refusal: input.refusal,
    delegations: (leadBotId, botId) => spine.runs.list({ kind: "delegation", roleId: role.roleId, botId })
      .filter((run) => run.requester?.botId === leadBotId && spine.chains.stepOf(run.id) === null).length,
  }));
}

export function createReviewWaitingSource(deps: {
  /** Each reason's facts, or null while the routing spine is off. */
  facts(): readonly ReviewWaitingFacts[] | null;
}): NeedsYouSource {
  return {
    name: REVIEWS_SOURCE,
    items() {
      const facts = deps.facts();
      if (!facts) return null;
      return facts.map(reviewWaitingItem).filter((item): item is NeedsYouOpen => item !== null);
    },
  };
}
