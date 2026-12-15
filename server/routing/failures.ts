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
// - invalid request, provider safety: no fallback; back to the lead.
// - the worker's own `failed`, `too_big` or `blocked`: back to the lead with
//   the result and a hint to re-split or sharpen the brief.
//
// Owner rules (owner-questions A3, question 15): bots have no fallback chains
// of their own, and recovery never changes a bot default or a thread outside
// the run: a new selection is a new run (previous_run_id) in a fresh thread,
// with one `recovery` ModelChange of scope `run`. It never moves above the
// failed run's tier, and so never to a tier the role does not allow.
//
// Pure functions, plus the in-process waiter for `waiting(quota)` runs. A
// restart turns a waiting run `interrupted` (the runs boot pass); durable
// timers are build step 3.
import type { PoolKey, RolePolicy } from "../../shared/routing.ts";
import type { Headroom } from "./quota.ts";
import { AUTH_FAILURE_CLASS, type ModelRef } from "./model-auth.ts";
import { candidates, decide, type Decided, type Exclusion, type RouteConstraints, type RouteProfile, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";

/** A worker's own report, as a failure class. */
export const WORKER_FAILURE_CLASSES = { failed: "worker_reported", too_big: "worker_too_big", blocked: "worker_blocked" } as const;
/** Failures that say the model could not do the work (S1 escalation
 * ladder): the worker itself reported `failed`. Not a quota, sign-in or
 * engine failure (those move to another candidate at the same tier), and
 * not too_big or blocked, which a better split or brief fixes. */
export const CAPABILITY_FAILURE_CLASSES: readonly string[] = [WORKER_FAILURE_CLASSES.failed];
export const isCapabilityFailure = (failureClass: string | null): boolean => failureClass !== null && CAPABILITY_FAILURE_CLASSES.includes(failureClass);
/** The engine could not start the turn (a setup error). */
export const ENGINE_STARTUP_CLASS = "engine_startup";
/** Recovery found no pool entry to move the run to. */
export const NO_CANDIDATE_CLASS = "no-candidate";

const TRANSIENT = new Set(["rate_limited", "overloaded", "server_error", "connection_reset", "timeout"]);
const NO_FALLBACK = new Set(["invalid_request", "provider_safety"]);
const WORKER = new Set<string>(Object.values(WORKER_FAILURE_CLASSES));
/** Classes that move the run to another candidate, and what they rule out. */
const REROUTE: Record<string, "limited" | "account" | "sign-in" | "entry"> = { quota: "limited", [AUTH_FAILURE_CLASS]: "sign-in", [ENGINE_STARTUP_CLASS]: "account", unknown_model: "entry" };

export type ReportReason = "no-fallback" | "worker" | "transient" | "no-role" | "other";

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
      return `hint: re-split the task or sharpen the brief, then delegate again with previous_run ${run.id}. A tier above the role's default on a first failure needs a reason that says why a better brief is not enough.`;
    case "no-fallback":
      return "hint: no other model is tried for this failure; change the request or the brief before you delegate again.";
    case "transient":
      return "hint: the engine retried with backoff and still failed; try again later or pick another candidate.";
    case "no-role":
      return "hint: this run serves no role, so Hattera cannot pick another candidate; delegate again with a role or another selection.";
    case "other":
      return "hint: delegate again once the cause is clear.";
  }
}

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
  | { ok: false; excluded: Exclusion[]; text: string };

/**
 * The router's next candidate for a failed run: the best ranked candidate at
 * or below the failed run's tier (never an escalation), chosen by the router
 * within that tier. The decision is the system's, with the reason recorded.
 */
export function rerouteDecision(world: RouterWorld, input: RerouteInput): Rerouted {
  const { failed, role } = input;
  const profile: RouteProfile = input.profile.highRisk ? { highRisk: true } : {};
  const constraints: RouteConstraints = { ...input.constraints, avoid: input.avoid };
  const list = candidates(world, role, profile, constraints);
  const failedTier = world.pool.entries.find((entry) => entry.instanceId === failed.requested.instanceId && entry.model === failed.requested.model
    && entry.variant === (failed.requested.variant ?? ""))?.tier ?? undefined;
  const ceiling = failedTier === undefined ? world.pool.tiers.indexOf(role.defaultTier) : world.pool.tiers.indexOf(failedTier);
  const next = list.candidates.find((candidate) => world.pool.tiers.indexOf(candidate.tier) <= ceiling);
  if (!next) {
    const above = list.candidates.filter((candidate) => world.pool.tiers.indexOf(candidate.tier) > ceiling).length;
    const excluded = list.excluded.map((entry) => `${entry.key.instanceId} · ${entry.key.model} (${entry.code})`);
    return {
      ok: false,
      excluded: list.excluded,
      text: `no candidate left for the ${role.roleId} role at or below tier ${failedTier ?? role.defaultTier}${excluded.length ? `; excluded: ${excluded.join(", ")}` : ""}${above ? `; ${above} candidate(s) above that tier are left to you` : ""}`,
    };
  }
  const decided = decide(world, {
    role,
    profile: { ...profile, tier: next.tier },
    // The same constraints the candidates above were listed under.
    constraints,
    requestedBy: { kind: "system", component: "failure-table" },
    reason: `recovery: run ${failed.id} failed (${input.failureClass})`,
  });
  if (!decided.ok) return { ok: false, excluded: decided.excluded, text: decided.error };
  return { ok: true, decision: decided.decision };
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

// ── waiting(quota) ──────────────────────────────────────────────────────

export interface Timers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: Timers = {
  set(callback, ms) {
    const handle = setTimeout(callback, Math.max(0, ms));
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Resumes waiting runs at their reset, in process only. */
export interface RunWaiter {
  /** Calls `resume` once at `until` (or at once when it has passed). */
  schedule(runId: string, until: number, resume: () => void): void;
  /** Runs waiting now. */
  waiting(): string[];
  cancel(runId: string): void;
  stop(): void;
}

export function createRunWaiter(now: () => number = Date.now, timers: Timers = REAL_TIMERS): RunWaiter {
  const pending = new Map<string, unknown>();
  return {
    schedule(runId, until, resume) {
      const earlier = pending.get(runId);
      if (earlier !== undefined) timers.clear(earlier);
      pending.set(runId, timers.set(() => {
        pending.delete(runId);
        resume();
      }, until - now()));
    },
    waiting: () => [...pending.keys()],
    cancel(runId) {
      const handle = pending.get(runId);
      if (handle !== undefined) timers.clear(handle);
      pending.delete(runId);
    },
    stop() {
      for (const handle of pending.values()) timers.clear(handle);
      pending.clear();
    },
  };
}
