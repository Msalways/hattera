// Escapes (assurance-routing plan, section 7): a defect found after a
// delegated run delivered its work, past whatever checking its risk bought.
// Two sources, both stored on runs (0084):
// - a later run marked as the fix of that run (`fixes_run_id`: the lead's
//   delegate or room ask with related_run and fixes_related);
// - the owner marking the delivered result wrong, with a short reason
//   (`wrong_reason`, `wrong_at`), which the owner may take back.
// The routing report counts a run as escaped once, whichever source or
// sources marked it (assurance-report.ts).
//
// What counts as delivered is decided here, once, for the report's escape
// denominator and the owner's mark alike. A review in a review chain judges
// other work and delivers none. A review the lead asks for itself, outside
// any chain (a run on the reviewing role, D7's manual QA), delivers only
// when its result left a lasting change (assurance.ts isLasting): a plain
// verdict is not work a person could later find wrong.
import { deliveredWork, isLasting } from "./assurance.ts";
import type { ChainStep, DelegatedResult } from "./delegate.ts";
import type { ReviewChains } from "./review-chain.ts";
import { REVIEW_ROLE } from "./roles.ts";
import type { Run, RunStore } from "./runs.ts";

/** The longest reason the owner gives, one line. */
export const MAX_WRONG_REASON = 500;

/** Whether the run is a review the lead asked for itself: a delegated run
 * on the reviewing role that is no step of a review chain. `chainStep`:
 * the run's step in a chain, or null when it is none. */
export function leadAskedReview(run: Pick<Run, "kind" | "roleId">, chainStep: ChainStep | null): boolean {
  return run.kind === "delegation" && run.roleId === REVIEW_ROLE && chainStep === null;
}

/** Whether the run delivered work a person could find wrong: a delegated
 * run that succeeded with work delivered (assurance.ts deliveredWork), is
 * no review in a chain, and, when it is a review the lead asked for, left a
 * lasting change. `chainStep`: the run's step in a chain, or null. */
export function deliveredByRun(run: Pick<Run, "kind" | "status" | "result" | "roleId">, chainStep: ChainStep | null): boolean {
  if (run.kind !== "delegation" || chainStep === "review" || run.status !== "succeeded") return false;
  const result = (run.result ?? null) as DelegatedResult | null;
  if (!deliveredWork(result)) return false;
  return !leadAskedReview(run, chainStep) || isLasting(result);
}

export type MarkWrongOutcome = { ok: true; run: Run } | { ok: false; status: 400 | 404 | 409; error: string };

/** The owner marks a delivered result wrong, or (reason null) takes the
 * mark back. Only a run that delivered work can be marked. */
export function markWrong(deps: { runs: Pick<RunStore, "get" | "markWrong">; chains: Pick<ReviewChains, "stepOf"> }, runId: string, reason: string | null): MarkWrongOutcome {
  const run = deps.runs.get(runId);
  if (!run) return { ok: false, status: 404, error: `There is no run ${runId}.` };
  if (reason === null) {
    if (!run.markedWrong) return { ok: false, status: 409, error: `Run ${runId} is not marked wrong.` };
    return { ok: true, run: deps.runs.markWrong(runId, null) };
  }
  const text = reason.trim();
  if (!text || text.length > MAX_WRONG_REASON || /[\r\n]/.test(text)) {
    return { ok: false, status: 400, error: `Say what was wrong: one line of at most ${MAX_WRONG_REASON} characters.` };
  }
  const step = deps.chains.stepOf(runId)?.step ?? null;
  if (step === "review") return { ok: false, status: 409, error: `Run ${runId} is a review of other work; mark the reviewed run wrong instead.` };
  if (leadAskedReview(run, step) && !deliveredByRun(run, step)) {
    return { ok: false, status: 409, error: `Run ${runId} is a review the lead asked for, and it changed nothing; mark the reviewed run wrong instead.` };
  }
  if (!deliveredByRun(run, step)) {
    return { ok: false, status: 409, error: `Run ${runId} delivered no work (${run.kind}, ${run.status}); only a delegated run's delivered result can be marked wrong.` };
  }
  return { ok: true, run: deps.runs.markWrong(runId, text) };
}
