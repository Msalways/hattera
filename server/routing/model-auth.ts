// A model's sign-in fact as runs and sign-in checks observed it (model-facts
// rule 3). Sign-in is per model: a run that fails on sign-in marks only its
// own model `missing` (source `observed`), never the rest of its account,
// and a later run that gets through on the same model clears it. Hattera's
// sign-in check (auth-check.ts) is one more such observation, sourced
// `probed`: one that gets through clears a refusal the same way, so a model
// whose key the owner fixed does not stay blocked until some run happens to
// try it. The catalog's own fact (what the engine or Hattera's credential
// check said) stands until a run or a check says otherwise.
import type { ModelAuth, ModelAuthCheck, PoolEntry, PoolResponse } from "../../shared/routing.ts";
import { UNKNOWN_AUTH } from "../../shared/routing.ts";
import type { Run } from "./runs.ts";

/** The failure class (retry.ts's vocabulary) a run ends with when it failed
 * on sign-in. */
export const AUTH_FAILURE_CLASS = "auth";

/** The last thing runs or sign-in checks showed about one model's sign-in. */
export interface AuthObservation {
  outcome: "signed-in" | "refused";
  at: number;
  /** A run showed it, or Hattera's sign-in check. */
  by: "run" | "check";
}

/** A model of one engine; sign-in does not depend on the variant. */
export interface ModelRef {
  instanceId: string;
  model: string;
}

export type ObservedAuth = (key: ModelRef) => AuthObservation | null;

/** What sign-in checks showed of one model (auth-check-store.ts): the last
 * check that got an answer, and the last check of any kind. */
export interface AuthCheckRecord extends ModelRef {
  observed: { outcome: AuthObservation["outcome"]; at: number } | null;
  last: ModelAuthCheck;
}

export const modelKey = (key: ModelRef) => `${key.instanceId}\u0000${key.model}`;

/** What a run showed about its model's sign-in, or null when it showed
 * nothing: failing on sign-in refuses; succeeding, or the engine reporting
 * it ran the requested model, gets through. */
function observation(run: Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "requested">): AuthObservation["outcome"] | null {
  if (run.status === "failed" && run.failureClass === AUTH_FAILURE_CLASS) return "refused";
  if (run.status === "succeeded") return "signed-in";
  if (run.actualSource === "engine_reported" && run.actualModel === run.requested.model) return "signed-in";
  return null;
}

/** Each model's latest sign-in observation across `runs` and the sign-in
 * checks' answers. On the same instant a check's answer wins: it is the
 * newer question. */
export function observedAuth(
  runs: readonly Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "requested" | "updatedAt">[],
  checks: readonly AuthCheckRecord[] = [],
): ObservedAuth {
  const latest = new Map<string, AuthObservation>();
  const note = (key: ModelRef, seen: AuthObservation) => {
    const known = latest.get(modelKey(key));
    if (!known || seen.at >= known.at) latest.set(modelKey(key), seen);
  };
  for (const run of runs) {
    const outcome = observation(run);
    if (outcome) note(run.requested, { outcome, at: run.updatedAt, by: "run" });
  }
  for (const check of checks) {
    if (check.observed) note(check, { ...check.observed, by: "check" });
  }
  return (key) => latest.get(modelKey(key)) ?? null;
}

/** The model's sign-in fact: the catalog's, unless a run or a check since
 * showed more. A refusal makes it `missing`. Getting through clears a
 * `missing` (to unknown: neither says whether a credential was used) and
 * confirms a `present`. A run's word is sourced `observed`, a check's
 * `probed`. */
export function effectiveModelAuth(catalog: ModelAuth, seen: AuthObservation | null): ModelAuth {
  if (!seen) return catalog;
  const source = seen.by === "check" ? "probed" : "observed";
  if (seen.outcome === "refused") return { value: "missing", source };
  if (catalog.value === "missing") return UNKNOWN_AUTH;
  if (catalog.value === "present") return { value: "present", source };
  return catalog;
}

/** What the pool page shows beside a model's sign-in fact: its last check,
 * and whether one is queued or running. */
export type AuthCheckState = (key: ModelRef) => { lastCheck: ModelAuthCheck | null; checking: boolean };

/** The pool with each listed entry's sign-in fact as runs and checks
 * observed it, and, when `checks` is given, the evidence behind it. */
export function withObservedAuth(pool: PoolResponse, seen: ObservedAuth, checks?: AuthCheckState): PoolResponse {
  return {
    ...pool,
    entries: pool.entries.map((entry): PoolEntry => {
      if (entry.auth === null) return entry;
      const latest = seen(entry);
      const auth = effectiveModelAuth(entry.auth, latest);
      if (!checks) return { ...entry, auth };
      return { ...entry, auth, authEvidence: { refusedAt: latest?.outcome === "refused" ? latest.at : null, ...checks(entry) } };
    }),
  };
}
