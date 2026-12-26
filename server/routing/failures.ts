// The failure-to-action table for delegated runs (P1-16, model-routing
// section 2.5). When a delegated run ends in a failure, its class (retry.ts's
// vocabulary, plus the worker's own report) decides one action:
//
// - transient (429, 5xx, timeout, reset): the driver already retried the
//   same selection with backoff (retry.ts); a run that still fails goes back
//   to the lead.
// - quota: the account is marked limited (spine.noteTurnError). A reset
//   within the owner's wait threshold parks the run `waiting(quota)` and
//   resumes it on the same selection at the reset; otherwise a new run on
//   the router's next candidate.
// - auth, unknown model, engine startup failure: a new run on the router's
//   next candidate (unknown model also marks the pool entry unavailable for
//   that account). A sign-in failure rules out only the model that failed
//   (any variant), never the rest of its account: sign-in is per model
//   (model-facts rule 3). The run's record also marks the model `missing`
//   for later routing until a run on it gets through (model-auth.ts).
// - the owner's yes to spending money on the run's account is gone: a new run
//   on the router's next candidate, also for a run that serves no role.
// - invalid request, provider safety: no fallback; back to the lead.
// - the worker's own `failed`, `too_big` or `blocked`: back to the lead with
//   the result and a hint to re-split or sharpen the brief.
// - `checks_failed` (unstructured.ts, C12): a worker that ended without
//   submit_result left commits, and the project's tests Hattera ran on that
//   committed head did not pass: what a refused "done" is for a worker that
//   cannot call submit_result. Back to the lead with the check output. Its
//   work moves up a level when it is handed out again (router.ts).
// - `review_blocked` (review-chain.ts): the run succeeded, but blocking
//   review findings survived the chain's rework rounds. It is an outcome
//   class, not a status: the run keeps its result and reads review state
//   `blocked` (outcomeClassOf). The lead decides; it is a failed check too.
//
// Owner rules (owner-questions A3, question 15): bots have no fallback chains
// of their own, and recovery never changes a bot default or a thread outside
// the run: a new selection is a new run (previous_run_id) in a fresh thread,
// with one `recovery` ModelChange of scope `run`. The work stays at its level:
// the router's order decides who takes it (router.ts).
//
// Pure functions. A `waiting(quota)` run resumes through a durable
// `run_resume` timer (P2-10, timers.ts), so it outlasts a restart.
import type { PoolKey, RolePolicy } from "../../shared/routing.ts";
import type { Headroom } from "./quota.ts";
import { leadLabel } from "./lead-routing.ts";
import { AUTH_FAILURE_CLASS, type ModelRef } from "./model-auth.ts";
import { decide, type Decided, type DecideRequest, type Exclusion, type RouteConstraints, type RouteProfile, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";

/** A worker's own report, as a failure class. */
export const WORKER_FAILURE_CLASSES = { failed: "worker_reported", too_big: "worker_too_big", blocked: "worker_blocked" } as const;
/** Blocking review findings survived the chain's rework rounds. */
export const REVIEW_BLOCKED_CLASS = "review_blocked";
/** A worker that ended without submit_result left commits whose tests
 * failed when Hattera ran them (C12). */
export const CHECKS_FAILED_CLASS = "checks_failed";
/** How a run's work turned out, as a class: its failure class, else
 * `review_blocked` for a run whose review ended blocked, else null. */
export const outcomeClassOf = (run: Pick<Run, "failureClass"> & { reviewState?: Run["reviewState"] }): string | null =>
  run.failureClass ?? (run.reviewState === "blocked" ? REVIEW_BLOCKED_CLASS : null);
/** The run's account needs the owner's yes to spending money, and has none
 * (any more): the turn did not start. */
export const NEEDS_YES_CLASS = "needs_yes";
/** The owner gave the work another level before the run had started: it does
 * not start, and another run takes the work at that level. */
export const OWNER_LEVEL_CLASS = "owner_level";
/** The engine could not start the turn (a setup error). */
export const ENGINE_STARTUP_CLASS = "engine_startup";
/** Recovery found no pool entry to move the run to. */
export const NO_CANDIDATE_CLASS = "no-candidate";

const TRANSIENT = new Set(["rate_limited", "overloaded", "server_error", "connection_reset", "timeout"]);
const NO_FALLBACK = new Set(["invalid_request", "provider_safety"]);
const WORKER = new Set<string>([...Object.values(WORKER_FAILURE_CLASSES), CHECKS_FAILED_CLASS]);
/** Classes that move the run to another candidate, and what they rule out. */
const REROUTE: Record<string, "limited" | "account" | "sign-in" | "entry"> = { quota: "limited", [NEEDS_YES_CLASS]: "limited", [OWNER_LEVEL_CLASS]: "limited", [AUTH_FAILURE_CLASS]: "sign-in", [ENGINE_STARTUP_CLASS]: "account", unknown_model: "entry" };

export type ReportReason = "no-fallback" | "worker" | "transient" | "no-role" | "review" | "other";

export type FailureAction =
  | { kind: "report"; reason: ReportReason }
  | { kind: "wait"; until: number }
  | { kind: "reroute" };

/**
 * What to do with a delegated run that failed with `failureClass`.
 * `headroom` is the quota ledger's view of the run's account, read after
 * the limit error was recorded; `routed` says whether the run serves a role
 * the router can pick another candidate for (a run on a lead's explicit
 * pick outside any role cannot).
 */
export function failureAction(input: { failureClass: string; headroom: Headroom | null; routed: boolean }): FailureAction {
  const { failureClass, headroom } = input;
  if (failureClass === "quota" && headroom?.status === "limited" && headroom.waitAdvised && headroom.until !== null) {
    return { kind: "wait", until: headroom.until };
  }
  // Whatever it was asked on, a run never goes on without the yes.
  if (failureClass === NEEDS_YES_CLASS) return { kind: "reroute" };
  if (REROUTE[failureClass]) return input.routed ? { kind: "reroute" } : { kind: "report", reason: "no-role" };
  if (NO_FALLBACK.has(failureClass)) return { kind: "report", reason: "no-fallback" };
  if (WORKER.has(failureClass)) return { kind: "report", reason: "worker" };
  if (TRANSIENT.has(failureClass)) return { kind: "report", reason: "transient" };
  return { kind: "report", reason: "other" };
}

/** The line the lead reads under a failed run's report: what happens next. */
export function reportHint(reason: ReportReason, run: Pick<Run, "id">): string {
  switch (reason) {
    case "worker":
      return `hint: re-split the task or sharpen the brief, then delegate again with previous_run ${run.id}. Work moves up a level only when Hattera's tests or an independent review found its result wrong, never on the worker's word or a reason alone.`;
    case "no-fallback":
      return "hint: no other model is tried for this failure; change the request or the brief before you delegate again.";
    case "transient":
      return "hint: the engine retried with backoff and still failed; try again later or pick another candidate.";
    case "review":
      return "hint: this was a review; its review chain asks another reviewer on its own.";
    case "no-role":
      return "hint: this run serves no role, so Hattera cannot pick another candidate; delegate again with a role or another selection.";
    case "other":
      return "hint: delegate again once the cause is clear.";
  }
}

/** Why another run takes a run's work, as it is recorded with the change. */
export const rerouteReason = (runId: string, failureClass: string): string =>
  (failureClass === OWNER_LEVEL_CLASS ? `the owner gave the work of run ${runId} another level before it started` : `recovery: run ${runId} failed (${failureClass})`);

/** What earlier attempts of one piece of work rule out for the next one:
 * an account whose engine could not start, a model that failed on sign-in,
 * and a model an account did not know. A quota limit is the ledger's, not
 * this list's. */
export interface RouteAvoid {
  accounts: string[];
  signInModels: ModelRef[];
  entries: PoolKey[];
}

export function avoidedBy(chain: readonly Pick<Run, "failureClass" | "requested">[]): RouteAvoid {
  const accounts = new Set<string>();
  const signInModels = new Map<string, ModelRef>();
  const entries: PoolKey[] = [];
  for (const run of chain) {
    const rule = run.failureClass ? REROUTE[run.failureClass] : undefined;
    if (rule === "account") accounts.add(run.requested.instanceId);
    if (rule === "sign-in") signInModels.set(`${run.requested.instanceId}\u0000${run.requested.model}`, { instanceId: run.requested.instanceId, model: run.requested.model });
    if (rule === "entry") entries.push({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "" });
  }
  return { accounts: [...accounts].sort(), signInModels: [...signInModels.values()], entries };
}

/** The original route of the failed run: the role and the brief's profile
 * and constraints, so the next candidate is chosen on the same terms. */
export interface RerouteInput {
  failed: Run;
  failureClass: string;
  role: RolePolicy;
  profile: RouteProfile;
  constraints: Omit<RouteConstraints, "avoid" | "requesterVendor">;
  avoid: RouteAvoid;
}

export type Rerouted =
  | { ok: true; decision: Extract<Decided, { ok: true }>["decision"] }
  | { ok: false; excluded: Exclusion[]; text: string; /** The same refusal for the lead: entries by id. */ leadText: string };

/**
 * The router's next candidate for a failed run: the same work at the same
 * level, without what the earlier attempts ruled out, so the next entry of
 * the level takes it before another level does. The decision is the
 * system's, with the reason recorded. The original route's evidence of a
 * failed check still holds.
 */
export function rerouteDecision(world: RouterWorld, input: RerouteInput): Rerouted {
  const { failed, role, profile } = input;
  const request: DecideRequest = {
    role,
    profile,
    constraints: { ...input.constraints, avoid: input.avoid },
    requestedBy: { kind: "system", component: "failure-table" },
    reason: rerouteReason(failed.id, input.failureClass),
  };
  const decided = decide(world, request);
  if (decided.ok) return { ok: true, decision: decided.decision };
  const forLead = decide(world, { ...request, brandFree: leadLabel });
  return { ok: false, excluded: decided.excluded, text: decided.error, leadText: forLead.ok ? "" : forLead.error };
}

/** The short note a new run gets when the run it replaces made progress:
 * its result or last message, and its thread. Full continuation packets
 * come with the context assembler. */
export function continuationNote(previous: Pick<Run, "id" | "threadId">, failureClass: string, last: string | null): string {
  return [
    `[Continuation of run ${previous.id}, which stopped (${failureClass}) after making progress. Its thread: ${previous.threadId ?? "none"}.]`,
    ...(last ? [`Its last message: ${last.slice(0, 1_000)}`] : []),
    "Check what is already done before you redo it.",
  ].join("\n");
}

/** The first line a resumed run's worker reads. */
export function resumeNote(run: Pick<Run, "id">): string {
  return `[Run ${run.id} resumes: the account's usage window has reset. Carry on with the brief above from where you stopped.]`;
}
