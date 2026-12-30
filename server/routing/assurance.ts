// How strongly a run's work is checked (assurance-routing plan, sections
// 4.2 and 5.4; owner decisions D3 and D4). Pure rules; the review chain
// (review-chain.ts) acts on them.
//
// - A role's definition carries an assurance policy per task risk (0082):
//   review off, only for a lasting result, or always; the rework rounds a
//   blocking review buys; another bot's review preferred (with none, the work
//   goes on and says so) or required (it waits). A delegated root run freezes its role's policy at creation,
//   so an owner edit never changes a live chain.
// - Seeds: a doing role is not reviewed at low risk, is reviewed at normal
//   risk only when its result is lasting (one rework round, another bot's
//   review preferred), and always at high risk (two rounds, one required). A reviewing role (writer class `reader`) and
//   the knowledge role are never reviewed: reviews are not reviewed.
// - "Lasting" in v1: the run worked in a writing workspace and left a
//   non-empty change there (the workspace stamp its result carries). A
//   result with no workspace (an answer, a draft, a file outside a
//   workspace) is not known to be lasting: v1 has no record of what such a
//   run wrote (the write log is not built). So it is reviewed only where
//   review is `always`, which the seeds set at high risk.
// - A chain starts on a `done` result, a `done_unverified` one (a worker
//   with no submit_result whose commits passed Hattera's checks, C12), or a
//   `partial` one that left a change in its workspace (C10). Nothing is
//   reviewed that delivered nothing (blocked, too_big, failed) or whose
//   text alone came back (unstructured: no workspace, or no commits; the
//   lead reads it).
import { DOING_ASSURANCE, UNCHECKED_ASSURANCE, type AssurancePolicy, type AssuranceStep, type WriterClass } from "../../shared/routing.ts";
import type { DelegatedResult } from "./delegate.ts";
import type { Risk } from "./risk.ts";

export { DOING_ASSURANCE, UNCHECKED_ASSURANCE };

const KNOWLEDGE_ROLE_ID = "knowledge";

/** The policy a role gets when it is made, or when its writer class
 * changes (roles.ts): its class's seed. */
export function seedAssurance(roleId: string, writerClass: WriterClass): AssurancePolicy {
  return writerClass === "reader" || roleId === KNOWLEDGE_ROLE_ID ? UNCHECKED_ASSURANCE : DOING_ASSURANCE;
}

/** A stored policy read back; null when it is not one. */
export function parseAssurance(value: unknown): AssurancePolicy | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const step = (found: unknown): AssuranceStep | null => {
    const item = found as Partial<AssuranceStep> | null;
    if (!item || typeof item !== "object") return null;
    if (item.review !== "off" && item.review !== "lasting" && item.review !== "always") return null;
    if (!Number.isInteger(item.rounds) || (item.rounds as number) < 0) return null;
    if (item.diversity !== "preferred" && item.diversity !== "required") return null;
    return { review: item.review, rounds: item.rounds as number, diversity: item.diversity };
  };
  const low = step(raw.low);
  const normal = step(raw.normal);
  const high = step(raw.high);
  return low && normal && high ? { low, normal, high } : null;
}

/** Whether a result is lasting in v1: a change left in a writing
 * workspace (its stamp). See the file comment for the limit. */
export function isLasting(result: Pick<DelegatedResult, "workspace"> | null): boolean {
  const stamp = result?.workspace;
  return stamp !== undefined && stamp.purpose !== "review" && stamp.diff.files > 0;
}

/** Whether a result delivered work a review can judge: `done`,
 * `done_unverified` (C12), or a `partial` that left a change (C10). */
export function deliveredWork(result: Pick<DelegatedResult, "status" | "workspace"> | null): boolean {
  return result !== null && (result.status === "done" || result.status === "done_unverified" || (result.status === "partial" && isLasting(result)));
}

/** What a chain start reads of the ended run. */
export interface ChainStartInput {
  policy: AssurancePolicy | null;
  risk: Risk;
  result: DelegatedResult | null;
}

/** Why the run's work is reviewed, with its round limit and diversity, or
 * null when it is not. */
export function reviewDue(input: ChainStartInput): { step: AssuranceStep; lasting: boolean; why: string } | null {
  const { policy, result } = input;
  if (!policy || !result) return null;
  const lasting = isLasting(result);
  // C10: a partial result is reviewed when it left a change; nothing is
  // reviewed that delivered nothing.
  if (!deliveredWork(result)) return null;
  const step = policy[input.risk];
  if (step.review === "off") return null;
  if (step.review === "lasting" && !lasting) return null;
  const why = step.review === "always" ? `risk ${input.risk}: always reviewed` : `risk ${input.risk}: the result left a lasting change`;
  return { step, lasting, why };
}

/** Whether a run's work can require a review when it ends: a root run
 * whose frozen policy does not turn review off at its risk. Ahead of need
 * (reviewer lookup plan 4.4): the delegate reply's note and Needs you's
 * item read it, before any chain exists. */
export function reviewPossible(run: { parentRunId: string | null; assurance: AssurancePolicy | null; risk: { level: Risk } }): boolean {
  return run.parentRunId === null && run.assurance !== null && run.assurance[run.risk.level].review !== "off";
}
