// Escapes (assurance-routing plan, section 7): a defect found after a
// delegated run delivered its work, past whatever checking its risk bought.
// Two sources, both stored on runs (0084):
// - a later run marked as the fix of that run (`fixes_run_id`: the lead's
//   delegate or room ask with related_run and fixes_related);
// - the owner marking the delivered result wrong, with a short reason
//   (`wrong_reason`, `wrong_at`), which the owner may take back.
// The routing report counts a run as escaped once, whichever source or
// sources marked it (assurance-report.ts).
import { deliveredWork } from "./assurance.ts";
import type { DelegatedResult } from "./delegate.ts";
import type { ReviewChains } from "./review-chain.ts";
import type { Run, RunStore } from "./runs.ts";

/** The longest reason the owner gives, one line. */
export const MAX_WRONG_REASON = 500;

/** Whether the run delivered work a person could find wrong: a delegated
 * run that succeeded with work delivered (assurance.ts deliveredWork), and
 * is not a review of someone else's work. */
export function deliveredByRun(run: Pick<Run, "kind" | "status" | "result">, isReviewStep: boolean): boolean {
  return run.kind === "delegation" && !isReviewStep && run.status === "succeeded" && deliveredWork((run.result ?? null) as DelegatedResult | null);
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
  const step = deps.chains.stepOf(runId)?.step;
  if (step === "review") return { ok: false, status: 409, error: `Run ${runId} is a review of other work; mark the reviewed run wrong instead.` };
  if (!deliveredByRun(run, false)) {
    return { ok: false, status: 409, error: `Run ${runId} delivered no work (${run.kind}, ${run.status}); only a delegated run's delivered result can be marked wrong.` };
  }
  return { ok: true, run: deps.runs.markWrong(runId, text) };
}
