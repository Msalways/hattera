// Needs you for reviews that wait on the owner (reviewer lookup plan 4.3):
// one blocking item per waiting reason only the owner can end
// (review-chain.ts OWNER_WAITS), while any review chain waits for it:
// `no_reviewer` (no bot of the verifier role can review for the chain's
// lead, a bot that did the work never counting; the owner binds one, bot by
// bot), `no_model` (no model in the pool can serve the role now) and
// `no_independent_model` (only the models that did the work can; the owner
// edits the pool in both, so no bot is offered), or `makers_unknown` (nobody
// recorded made some of the work, so no bot or model helps). A chain waits only where an
// independent review is required or the work changed its own checks
// (heldForChecks); elsewhere the work goes on unreviewed
// (review-chain.ts nothingIndependent). The owner may also accept the held
// work without a review, from the item. Ahead of need (4.4, S2) the same item is there while a
// live delegated root run's frozen policy can require a review at its risk
// (assurance.ts reviewPossible) and its lead has no usable verifier bot:
// "reviews will wait", not yet "runs are held". It leaves when a bot
// becomes usable, or no such chain or run is left. With no reviewing role
// at all (missing, or not a reader) the item is still built, and says so.
//
// The item is derived from the stored chains (their `waiting_reason`,
// 0085), never written: it cannot be spent, expire or be missed after a
// restart, and it leaves when no chain waits for that reason. It says how
// many runs are held, and lists the bots that would be usable if bound
// (role-target.ts usableRoleBots, per waiting chain's lead: so never that
// lead itself, nor a bot that did that work, one the lead cannot reach, a
// hidden one or one gone), each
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
import { NEEDS_YOU_REVIEW_WAITS, type NeedsYouHeldWork, type NeedsYouReviewer, type NeedsYouReviewWait } from "../../shared/api/needs-you.ts";
import type { RolePolicy } from "../../shared/routing.ts";
import { policyFor } from "../routing/lead-routing.ts";
import { usableRoleBots, type RoleBotRefusal } from "../routing/role-target.ts";
import { reviewRoleOf } from "../routing/review-chain.ts";
import { REVIEW_ROLE, servedRolesDelegationRefusal } from "../routing/roles.ts";
import { botsOf } from "../routing/independence.ts";
import type { RunStatus } from "../routing/runs.ts";
import { reviewPossible } from "../routing/assurance.ts";
import { sessionRoleFor } from "../routing/session-models.ts";
import type { RoutingSpine } from "../routing/spine.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";

export const REVIEWS_SOURCE = "reviews";

/** What the owner does about each wait: bind a bot to the role, edit the
 * pool, or read the work. Only a binding is offered bot by bot. */
const REMEDY: Record<NeedsYouReviewWait, "bind" | "pool" | "read"> = { no_reviewer: "bind", no_model: "pool", no_independent_model: "pool", makers_unknown: "read" };

/** A run in one of these may still end with work to review. */
const LIVE: readonly RunStatus[] = ["queued", "running", "waiting", "suspended", "paused_by_human"];

/** One chain that waits, as the item needs it. */
export interface WaitingChainFacts {
  chainId: string;
  createdAt: number;
  /** The lead whose work it holds. */
  requesterBotId: string;
  /** Runs whose work it holds for review (a group chain covers several). */
  held: number;
  /** Bots that took part in the work it holds (ReviewChains.makers): none of
   * them reviews it. */
  heldWorkBots: readonly string[];
  /** The run the owner may accept without a review, and its title. */
  work: NeedsYouHeldWork;
}

/** A live delegated run whose review will wait if it needs one when it
 * ends (ahead of need, plan 4.4 and S2). */
export interface AheadRunFacts {
  runId: string;
  createdAt: number;
  requesterBotId: string;
  /** The bot doing the work, if it has one yet. */
  botId: string | null;
}

/** Everything one reason's item is built from. */
export interface ReviewWaitingFacts {
  reason: NeedsYouReviewWait;
  /** Oldest first. */
  chains: readonly WaitingChainFacts[];
  /** Live runs whose review would wait for this reason (assurance.ts
   * reviewPossible, and no usable bot of the role for their lead). */
  ahead: readonly AheadRunFacts[];
  /** The role binding would add a bot to (verifier); null when there is no
   * reviewing role (missing, or it does not read): no bot can be offered,
   * and the item says so. */
  role: RolePolicy | null;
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

/** The item for one reason, or null when no chain waits for it and no
 * live run would. */
export function reviewWaitingItem(facts: ReviewWaitingFacts): NeedsYouOpen | null {
  const { chains, ahead, role } = facts;
  if (!chains.length && !ahead.length) return null;
  const leads = [...new Set([...chains.map((chain) => chain.requesterBotId), ...ahead.map((run) => run.requesterBotId)])];
  // Would be usable if bound: not bound yet, and usable for some lead by
  // the same rule a review start applies.
  const bound = new Set(role?.bots ?? []);
  const unbound = role ? facts.bots.filter((botId) => !bound.has(botId)) : [];
  // A bot that did one chain's work may still review another's.
  const waits = [...chains.map((chain) => ({ lead: chain.requesterBotId, makers: chain.heldWorkBots })), ...ahead.map((run) => ({ lead: run.requesterBotId, makers: run.botId ? [run.botId] : [] }))];
  const usable = new Set(waits.flatMap(({ lead, makers }) => usableRoleBots({ bots: unbound }, lead, facts.refusal(lead), makers).usable));
  const heldBy = new Set([...chains.flatMap((chain) => chain.heldWorkBots), ...ahead.flatMap((run) => (run.botId ? [run.botId] : []))]);
  const bots: NeedsYouReviewer[] = role && REMEDY[facts.reason] === "bind" ? unbound.filter((botId) => usable.has(botId)).map((botId) => ({
    botId,
    delegations: leads.reduce((sum, lead) => sum + facts.delegations(lead, botId), 0),
    didHeldWork: heldBy.has(botId),
    binding: bindingEffects(role, facts.roles, facts.tiers, botId),
  })) : [];
  // No bot preselected; one that did the held work goes last (a stable sort
  // keeps the owner's order otherwise).
  bots.sort((a, b) => Number(a.didHeldWork) - Number(b.didHeldWork));
  return {
    id: `${REVIEWS_SOURCE}:${facts.reason}`,
    kind: "review_waiting",
    where: null,
    review: {
      reason: facts.reason, remedy: REMEDY[facts.reason], roleId: role?.roleId ?? REVIEW_ROLE, tier: role?.defaultTier ?? "",
      held: chains.reduce((sum, chain) => sum + chain.held, 0), chains: chains.length, ahead: ahead.length,
      ...(role ? {} : { roleMissing: true as const }), work: chains.map((chain) => chain.work), bots,
    },
    link: settingsPath("routing"),
    createdAt: Math.min(...chains.map((chain) => chain.createdAt), ...ahead.map((run) => run.createdAt)),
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
  // No reviewing role (missing, or it does not read): the item is still
  // built from the waiting chains, and says no bot can be offered.
  const role = reviewRoleOf(input.roles);
  // A lead that no longer exists is no one to review for: its chains end
  // unreviewed (review-start.ts), and its runs never reach a review.
  const exists = new Set(input.bots);
  const unusable = (lead: string, makers: readonly string[]) => !role || usableRoleBots(role, lead, input.refusal(lead), makers).usable.length === 0;
  // Ahead of need: live root runs whose frozen policy asks for an independent
  // review at their risk, or are high risk, no chain yet, and no usable reviewer for their
  // lead. Where one is only preferred, nothing will wait.
  const live = LIVE.flatMap((status) => spine.runs.list({ kind: "delegation", status }))
    .filter((run) => run.requester && exists.has(run.requester.botId) && reviewPossible(run) && (run.risk.level === "high" || run.assurance?.[run.risk.level].diversity === "required") && run.reviewState === "none" && spine.chains.stepOf(run.id) === null
      && unusable(run.requester.botId, run.botId ? [run.botId] : []))
    .sort((a, b) => a.createdAt - b.createdAt);
  return NEEDS_YOU_REVIEW_WAITS.map((reason) => ({
    reason,
    chains: spine.chains.waitingFor(reason).flatMap((chain) => {
      const anchor = spine.runs.get(spine.chains.anchorOf(chain));
      if (!anchor?.requester || !exists.has(anchor.requester.botId)) return [];
      const work = spine.runs.get(chain.workRunId) ?? anchor;
      const changed = spine.runs.changedChecks(work);
      return [{
        chainId: chain.id, createdAt: chain.createdAt, requesterBotId: anchor.requester.botId,
        held: chain.groupId ? spine.chains.covered(chain.id).length : 1,
        heldWorkBots: botsOf(spine.chains.makers(chain.id)),
        work: { runId: work.id, title: work.brief?.title ?? null, ...(changed ? { changedChecks: changed } : {}) },
      }];
    }),
    // Only a missing reviewer can be foreseen before a chain exists.
    ahead: reason === "no_reviewer" ? live.map((run) => ({ runId: run.id, createdAt: run.createdAt, requesterBotId: run.requester!.botId, botId: run.botId })) : [],
    role, roles: input.roles, tiers: spine.pool.tiers(), bots: input.bots, refusal: input.refusal,
    delegations: (leadBotId, botId) => spine.runs.list({ kind: "delegation", roleId: REVIEW_ROLE, botId })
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
