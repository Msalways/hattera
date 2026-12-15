// A model's sign-in fact as runs observed it (model-facts rule 3). Sign-in
// is per model: a run that fails on sign-in marks only its own model
// `missing` (source `observed`), never the rest of its account, and a later
// run that gets through on the same model clears it. The catalog's own fact
// (what the engine or Hattera's credential check said) stands until a run
// says otherwise.
import type { ModelAuth, PoolEntry, PoolResponse } from "../../shared/routing.ts";
import { UNKNOWN_AUTH } from "../../shared/routing.ts";
import type { Run } from "./runs.ts";

/** The failure class (retry.ts's vocabulary) a run ends with when it failed
 * on sign-in. */
export const AUTH_FAILURE_CLASS = "auth";

/** The last thing runs showed about one model's sign-in. */
export interface AuthObservation {
  outcome: "signed-in" | "refused";
  at: number;
}

/** A model of one engine; sign-in does not depend on the variant. */
export interface ModelRef {
  instanceId: string;
  model: string;
}

export type ObservedAuth = (key: ModelRef) => AuthObservation | null;

const modelKey = (key: ModelRef) => `${key.instanceId}\u0000${key.model}`;

/** What a run showed about its model's sign-in, or null when it showed
 * nothing: failing on sign-in refuses; succeeding, or the engine reporting
 * it ran the requested model, gets through. */
function observation(run: Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "requested">): AuthObservation["outcome"] | null {
  if (run.status === "failed" && run.failureClass === AUTH_FAILURE_CLASS) return "refused";
  if (run.status === "succeeded") return "signed-in";
  if (run.actualSource === "engine_reported" && run.actualModel === run.requested.model) return "signed-in";
  return null;
}

/** Each model's latest sign-in observation across `runs`. */
export function observedAuth(runs: readonly Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "requested" | "updatedAt">[]): ObservedAuth {
  const latest = new Map<string, AuthObservation>();
  for (const run of runs) {
    const outcome = observation(run);
    if (!outcome) continue;
    const key = modelKey(run.requested);
    const seen = latest.get(key);
    if (!seen || run.updatedAt >= seen.at) latest.set(key, { outcome, at: run.updatedAt });
  }
  return (key) => latest.get(modelKey(key)) ?? null;
}

/** The model's sign-in fact: the catalog's, unless a run since showed more.
 * A refusal makes it `missing` (observed). Getting through clears a
 * `missing` (to unknown: the run does not say whether it used a credential)
 * and confirms a `present`. */
export function effectiveModelAuth(catalog: ModelAuth, seen: AuthObservation | null): ModelAuth {
  if (!seen) return catalog;
  if (seen.outcome === "refused") return { value: "missing", source: "observed" };
  if (catalog.value === "missing") return UNKNOWN_AUTH;
  if (catalog.value === "present") return { value: "present", source: "observed" };
  return catalog;
}

/** The pool with each listed entry's sign-in fact as runs observed it. */
export function withObservedAuth(pool: PoolResponse, seen: ObservedAuth): PoolResponse {
  return {
    ...pool,
    entries: pool.entries.map((entry): PoolEntry => entry.auth === null ? entry : { ...entry, auth: effectiveModelAuth(entry.auth, seen(entry)) }),
  };
}
