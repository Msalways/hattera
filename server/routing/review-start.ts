// Starting a review chain's review (review-chain.ts, step 2): the
// `start_review` outbox delivery, the boot and role-change reconcile, and the
// `review_recheck` timer all come here, and all do the same idempotent thing
// for a pending chain whose round has no review yet:
//
// 1. Find the reviewing role, verifier (the one role that reviews), and its
//    bots the requester may use (role-target.ts usableRoleBots: bound, not
//    the lead, not a bot that took part in making the work, existing, not
//    hidden, reachable).
// 2. Pick the model (reviewPick): known to be another than each that took
//    part in making the work, where the work stood or above. A model that comes back on
//    its own (a quota, an engine) is waited for (`model_unavailable`), at
//    most MODEL_WAIT_MS (a low-risk sample: SAMPLE_OWNER_WAIT_MS, R5).
//    With no such bot or model, or where nobody recorded made some of the
//    commits (`makers_unknown`), nothing independent can review the work
//    (review-chain.ts nothingIndependent). Where another reviewer is
//    only preferred, the chain ends unreviewed, says why in `unreviewed_for`,
//    and the work goes on. Where one is required, the chain waits for the
//    owner (OWNER_WAITS: a blocking Needs you item, the lead told once per
//    chain), and a role change, a restart or the recheck timer tries again.
// 0. A review that can never start (the reviewed run, its lead or its
//    workspace gone) does not wait: the chain ends unreviewed with why,
//    and its end wakes the lead (D5 decides).
// 3. Make the review checkout at the head the reviewed result was
//    stamped with (work in a workspace), and build the bundle. A review
//    group's first round (0083) reviews the integration workspace's head
//    request_review named instead, and its bundle holds every covered
//    slice's brief and result. The diff shown is of the commits under review
//    (reviewedFrom), the ones the makers are read from. A checkout that cannot be made is one failed
//    attempt of the round (chains.startFailed): retried by the recheck, and
//    after MAX_REVIEW_ATTEMPTS the chain ends unreviewed with the error.
// 4. In one transaction, checking again that the round still has no review:
//    record the decision, open the review run as a queued delegation (a
//    child of the reviewed run, so the same root; its brief is the bundle),
//    put it in the durable capacity queue on its role, and record it on the
//    chain. The runtime's queue drain starts it through dispatchQueued,
//    exactly as a delegated run that waited for a slot.
//
// Durability: the outbox row is claimed before its delivery acts, so a
// restart in the middle leaves the chain pending with no review run. The
// boot reconcile (reconcileReviews, after the outbox's own boot delivery)
// finds it and starts it. A review run already queued survives a restart as
// any queued delegation does, and is not started twice: step 4 checks the
// chain's round again inside its transaction.
import { DEFAULT_LEVEL, LEVELS, type Level, type RolePolicy } from "../../shared/routing.ts";
import { groupBase } from "../workspaces/commit-makers.ts";
import type { Workspace } from "../workspaces/workspaces.ts";
import type { DelegateRequest } from "./delegate.ts";
import type { QueuedRunPayload } from "./delegate-internal.ts";
import { BUNDLE_DIFF_BYTES, MODEL_WAIT_MS, noReviewerWhy, reviewBundle, reviewPick, reviewRoleOf, SAMPLE_OWNER_WAIT_MS, selectionOf, stampOfWork, type BundleDiff, type NothingIndependent, type ReviewChain, type WaitingReason } from "./review-chain.ts";
import { botsOf, factsOf, someoneUnknown } from "./independence.ts";
import type { RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";
import type { RoutingSpine } from "./spine.ts";
import { usableRoleBots, type RoleBotRefusal } from "./role-target.ts";

/** What starting a review needs from the runtime. */
export interface ReviewStartContext {
  /** The router's world now (synchronous: the engines as last read). */
  world(spine: RoutingSpine): RouterWorld;
  roles(spine: RoutingSpine): readonly RolePolicy[];
  /** Why `requesterBotId` may not hand `botId` work (gone, hidden, another
   * section, not an allowed peer), or null when it may: the same check a
   * role-addressed delegation and the capacity queue make. */
  refusal(requesterBotId: string): RoleBotRefusal;
  /** Whether the bot still exists. */
  botExists(botId: string): boolean;
}

export type ReviewStartOutcome =
  | { kind: "queued"; runId: string }
  | { kind: "waiting"; why: string }
  | { kind: "ended"; why: string }
  | { kind: "nothing"; why: string };

const UNFINISHED: readonly Run["status"][] = ["queued", "running", "waiting", "suspended", "paused_by_human"];
const short = (sha: string) => sha.slice(0, 12);

/** Why the chain's round needs no review start now, or null when it does. */
function notDue(spine: Pick<RoutingSpine, "chains" | "runs">, chain: ReviewChain | null): string | null {
  if (!chain || chain.state !== "pending") return "the chain is not pending";
  const round = spine.chains.steps(chain.id).filter((step) => step.round === chain.round);
  if (round.some((step) => step.step === "rework")) return `round ${chain.round} is being reworked`;
  if (round.some((step) => step.step === "review" && step.verdict !== null)) return `round ${chain.round} has its verdict`;
  const reviewing = round.find((step) => step.step === "review" && UNFINISHED.includes(spine.runs.get(step.runId)?.status ?? "failed"));
  if (reviewing) return `review run ${reviewing.runId} is ${spine.runs.get(reviewing.runId)!.status}`;
  return null;
}

/** The level the reviewed work was at, by its decision: for a group's first
 * review the hardest of the slices it covers. */
function levelOfWork(spine: Pick<RoutingSpine, "chains" | "runs" | "routeDecisions">, chain: ReviewChain, work: Run): Level {
  const runs = chain.groupId && chain.round === 1 ? [work, ...spine.chains.covered(chain.id).flatMap((id) => spine.runs.get(id) ?? [])] : [work];
  const levels = runs.map((run) => (run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId)?.level : null) ?? DEFAULT_LEVEL);
  return LEVELS.find((level) => levels.includes(level)) ?? DEFAULT_LEVEL;
}

/** The chain's review can never start: it ends unreviewed with why, and the
 * lead is woken by its end (review-chain.ts endUnreviewed). */
function end(spine: RoutingSpine, chainId: string, why: string): ReviewStartOutcome {
  return spine.chains.endUnreviewed(chainId, why) ? { kind: "ended", why } : { kind: "nothing", why: "the chain is not pending" };
}

const inFlight = new Set<string>();

/** Starts the review of the chain's current round if it has none: see the
 * file comment. Safe to call any number of times, from any trigger. */
export async function ensureReview(spine: RoutingSpine, context: ReviewStartContext, chainId: string): Promise<ReviewStartOutcome> {
  if (inFlight.has(chainId)) return { kind: "nothing", why: "a start is already under way" };
  inFlight.add(chainId);
  try {
    return await start(spine, context, chainId);
  } finally {
    inFlight.delete(chainId);
  }
}

async function start(spine: RoutingSpine, context: ReviewStartContext, chainId: string): Promise<ReviewStartOutcome> {
  const chain = spine.chains.get(chainId);
  const skip = notDue(spine, chain);
  if (skip) return { kind: "nothing", why: skip };
  const work = spine.runs.get(chain!.workRunId);
  const executor = spine.runs.get(spine.chains.anchorOf(chain!));
  // A review that can never start does not wait: the chain ends
  // unreviewed with why, as a run whose lead is gone fails in the capacity
  // queue, and D5 decides what happens to the work.
  const never = !work ? `the reviewed run ${chain!.workRunId} is gone`
    : !executor?.requester ? `run ${spine.chains.anchorOf(chain!)} has no lead to review it for`
      : !context.botExists(executor.requester.botId) ? `the lead that asked for the work (${executor.requester.botId}) is gone`
        : null;
  if (never || !work || !executor?.requester) return end(spine, chainId, never ?? "the reviewed run or its lead is gone");
  // Every wait rechecks.
  const wait = (reason: WaitingReason, why: string): ReviewStartOutcome => {
    spine.chains.setWaiting(chainId, why, true, reason);
    return { kind: "waiting", why };
  };
  // What is reviewed: the head the result was stamped with; for a group's
  // first round, the integration head it was asked for.
  const integration = chain!.groupId !== null && chain!.workspaceId !== null && chain!.headSha !== null && work.workspaceId !== chain!.workspaceId
    ? { workspaceId: chain!.workspaceId, headSha: chain!.headSha } : null;
  const stamp = integration ? { ...integration, purpose: "integration" as const } : stampOfWork(work);
  /** One failed attempt of the round (startFailed): retried by the recheck,
   * and after MAX_REVIEW_ATTEMPTS the chain ends unreviewed with this error,
   * whether the failure was passing or permanent. */
  const failedTry = (what: string, error: unknown): ReviewStartOutcome => {
    const why = `${what}: ${error instanceof Error ? error.message : String(error)}`;
    spine.chains.startFailed(chainId, why);
    return spine.chains.get(chainId)?.state === "pending" ? { kind: "waiting", why } : { kind: "ended", why };
  };
  let base: string | undefined;
  if (stamp && stamp.purpose !== "review") {
    // Nothing brings a workspace back: the work can never be reviewed.
    if (!spine.workspaces.get(stamp.workspaceId)) return end(spine, chainId, `the workspace of run ${work.id} (${stamp.workspaceId}) is gone, so its work cannot be reviewed`);
    try {
      base = await reviewedFrom(spine, chain!, stamp);
    } catch (error) {
      return failedTry(`the commits under review at ${short(stamp.headSha)} could not be read`, error);
    }
  }
  // The chain may have ended, or its review started, while that was read.
  const since = notDue(spine, spine.chains.get(chainId));
  if (since) return { kind: "nothing", why: since };
  const roles = context.roles(spine);
  const found = reviewRoleOf(roles);
  const world = context.world(spine);
  // Nobody reviews their own work: neither a bot nor a model that took part
  // in making it (independence.ts).
  const facts = factsOf(world);
  const makers = spine.chains.makers(chainId, facts);
  // Nothing independent: the chain waits for the owner only where they asked
  // for somebody else (the policy, or a rule of the role); otherwise the work
  // goes on, unreviewed and saying so. The one exception is R5: a low-risk
  // sample waits up to a day when its reviewer `exists` (another bot is bound
  // but out of reach, another model is in the pool but signed out or
  // limited). Where none exists at all, a sample does not wait either.
  const nobody = (reason: NothingIndependent, why: string, exists: boolean): ReviewStartOutcome => {
    const required = chain!.diversity === "required" || (reason !== "no_reviewer" && found !== null && found.diversity.some((rule) => rule.required && rule.differentFrom === work.roleId));
    spine.chains.nothingIndependent(chainId, reason, why, required || (chain!.sampled && exists));
    return spine.chains.get(chainId)?.state === "pending" ? { kind: "waiting", why } : { kind: "ended", why };
  };
  if (someoneUnknown(makers)) return nobody("makers_unknown", "could not tell who made the work: nobody Hattera has a record of made some of the commits under review, so no reviewer can be known to be somebody else. Another bot or model does not help: the owner reads the work", false);
  const otherBot = found?.bots.some((botId) => botId !== executor.requester!.botId && !botsOf(makers).includes(botId) && context.botExists(botId)) ?? false;
  const usable = found ? usableRoleBots(found, executor.requester.botId, context.refusal(executor.requester.botId), botsOf(makers)).usable : [];
  if (!found || !usable.length) return nobody("no_reviewer", noReviewerWhy(), otherBot);
  // The review runs on a bot the requester may use: the queue's candidates
  // are the same usable bots (the runtime's queue drain).
  const role = found;
  const model = work.actualModel ?? work.requested.model;
  const picked = reviewPick(world, role, {
    risk: chain!.risk, level: levelOfWork(spine, chain!, work), diversity: chain!.diversity, makers, names: spine.chains.names, failed: spine.chains.failedModels(chainId), tried: spine.chains.triedModels(chainId),
    ...(work.roleId ? { related: { roleId: work.roleId, instanceId: work.requested.instanceId, model,
      vendor: facts.vendorOf({ instanceId: work.requested.instanceId, model }) ?? facts.vendorOf(work.requested) } } : {}),
  });
  if (!picked.ok) {
    const why = `no model can review now for the ${role.roleId} role: ${picked.error}`;
    // A quota or an engine comes back on its own (a plain recheck), but the
    // work is not held for one that does not.
    const since = chain!.unavailableSince ?? world.now;
    // High-risk work waits for it as long as it takes, unless another
    // reviewer is required: then the owner is asked after a while.
    const patient = chain!.risk === "high" && chain!.diversity !== "required";
    if (picked.passing && (patient || world.now - since < (chain!.sampled ? SAMPLE_OWNER_WAIT_MS : MODEL_WAIT_MS))) return wait("model_unavailable", why);
    // What passes had its time; a sample waits for the owner only for what
    // they must end (a sign-in).
    return nobody(picked.reason, why, picked.exists && !picked.passing);
  }
  let checkout: Workspace | null = null;
  let diff: BundleDiff | null = null;
  if (stamp && stamp.purpose !== "review") {
    const slice = spine.workspaces.get(stamp.workspaceId)!;
    try {
      checkout = await spine.gitKind.createReview({ projectId: slice.projectId, componentId: slice.componentId, sha: stamp.headSha, ...(slice.sliceKey ? { sliceKey: `${slice.sliceKey}-review` } : {}) });
      const found = await spine.gitKind.diff(checkout.id, { hunks: true, maxHunkBytes: BUNDLE_DIFF_BYTES, ...(base ? { base } : {}) });
      diff = { mergeBase: found.mergeBase, totals: found.totals, text: found.hunks?.text ?? "", truncated: found.hunks?.truncated ?? false };
    } catch (error) {
      // A checkout made before the diff failed is not left behind.
      if (checkout) {
        const made = checkout;
        checkout = null;
        await discardCheckout(spine, made.id);
      }
      return failedTry(`the review checkout of ${short(stamp.headSha)} could not be made`, error);
    }
  }
  const earlier = spine.chains.findings(chainId).filter((finding) => finding.round < chain!.round && finding.severity === "blocking");
  const label = chain!.groupId ? spine.chains.group(chain!.groupId)?.label ?? chain!.groupId : null;
  const group = integration && label !== null
    ? { label, members: spine.chains.covered(chainId).map((id) => spine.runs.get(id)).filter((run): run is Run => run !== null && spine.chains.stepOf(run.id) === null) }
    : undefined;
  // A first review answers the breaks its chain carries from the work it
  // follows (a redo, a group's later head): shown with their quotes (A1).
  const carried = chain!.round === 1 ? spine.chains.carried(chainId) : [];
  const bundle = reviewBundle({ chain: chain!, work, diff, checkout: checkout ? { workspaceId: checkout.id, sha: stamp!.headSha } : null, earlier, reviewRole: role.roleId,
    ...(carried.length ? { carried } : {}), ...(group ? { group } : {}) });
  const title = (group ? `Review: group ${group.label}` : `Review: ${work.brief?.title ?? `run ${work.id}`}`).slice(0, 80);
  const request: DelegateRequest = {
    title,
    brief: { goal: group ? `Review the integration of review group "${group.label}" against its slices' briefs and report a verdict with findings.`
      : `Review the work of run ${work.id} against its brief and report a verdict with findings.`, doneCheck: "a verdict (approve or changes) with each finding's evidence" },
    chain: { step: "review", text: bundle },
  };
  const selection = selectionOf(picked.decision);
  const roomThreadId = spine.roomThreadRuns.threadOf(work);
  const queued = spine.runs.atomic(() => {
    // Checked again inside the write: a second trigger that got here first
    // already queued this round's review.
    if (notDue(spine, spine.chains.get(chainId))) return null;
    const decision = spine.routeDecisions.record(picked.decision);
    const review = spine.delegations.openWaiting({
      roleId: role.roleId, requested: selection, selectionSource: "router_top", routeDecisionId: decision.id,
      reason: `review of run ${work.id}, round ${chain!.round}: ${picked.diversity.note}`,
      request, requester: executor.requester!, parentRunId: work.id, risk: work.risk,
      ...(checkout ? { workspaceId: checkout.id } : {}),
    });
    const payload: QueuedRunPayload = { title, request, depth: 0, origin: null, ...(roomThreadId ? { roomThreadId } : {}) };
    spine.queue.enqueue({ kind: "run", ref: review.id, target: { kind: "role", id: role.roleId }, payload });
    spine.chains.recordReview({ chainId, round: chain!.round, runId: review.id, reviewedRunId: work.id, diversity: picked.diversity });
    return review;
  });
  if (!queued) {
    // The checkout made for this attempt is nobody's: it is not left behind.
    if (checkout) await discardCheckout(spine, checkout.id);
    return { kind: "nothing", why: "another start queued this round's review" };
  }
  return { kind: "queued", runId: queued.id };
}

/** The commit the reviewed work begins at, undefined when it is not known.
 * Who made what in the work copies it came from is read first, up to now. A
 * slice's result says where its work begins (workspaceStamp, which recorded
 * its commits). A group's review covers what the integration holds from its
 * first slice on, reworks there too: its commits are recorded here. */
async function reviewedFrom(spine: RoutingSpine, chain: ReviewChain, stamp: { workspaceId: string; headSha: string; purpose: Workspace["purpose"]; baseSha?: string }): Promise<string | undefined> {
  const group = chain.groupId !== null && stamp.purpose === "integration";
  const covered = group ? spine.chains.covered(chain.id).flatMap((id) => {
    const run = spine.runs.get(id);
    const made = run ? stampOfWork(run) : null;
    return made && made.purpose !== "review" ? [made] : [];
  }) : [];
  const copies = [...new Set([stamp.workspaceId, ...covered.map((made) => made.workspaceId)])];
  for (const workspaceId of copies) await spine.gitKind.noteWriter(workspaceId);
  if (!group) return stamp.purpose === "slice" ? stamp.baseSha : undefined;
  const slices = covered.map((made) => ({ head: made.headSha, base: made.baseSha ?? spine.workspaces.get(made.workspaceId)?.baseSha ?? null }));
  if (!slices.every((slice): slice is { head: string; base: string } => slice.base !== null)) return undefined;
  const base = await spine.gitKind.withGit(stamp.workspaceId, (git) => groupBase(git, stamp.headSha, slices));
  await spine.gitKind.noteWork(stamp.workspaceId, { id: chain.id, head: stamp.headSha, base, copies });
  return base === stamp.headSha ? undefined : base;
}

/** A review checkout no review run works in is discarded; a failure is
 * logged, and the boot sweep tries again (review-checkouts.ts). */
async function discardCheckout(spine: RoutingSpine, workspaceId: string): Promise<void> {
  await spine.gitKind.remove(workspaceId).catch((removal: unknown) =>
    console.error(`[review-chain] could not remove review checkout ${workspaceId}: ${removal instanceof Error ? removal.message : String(removal)}`));
}

/** Every pending chain whose round has no review yet: at boot (after the
 * outbox's own delivery), on a role change, and from the recheck timer. */
export async function reconcileReviews(spine: RoutingSpine, context: ReviewStartContext): Promise<ReviewStartOutcome[]> {
  const outcomes: ReviewStartOutcome[] = [];
  for (const chain of spine.chains.pending()) {
    try {
      outcomes.push(await ensureReview(spine, context, chain.id));
    } catch (error) {
      console.error(`[review-chain] could not start the review of chain ${chain.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return outcomes;
}
