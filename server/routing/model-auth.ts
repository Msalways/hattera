// A model's sign-in fact as runs and sign-in checks observed it (model-facts
// rule 3). Sign-in is per model: a run that fails on sign-in marks only its
// own model `missing` (source `observed`), never the rest of its account,
// and a later run that gets through on the same model clears it. Hattera's
// sign-in check (auth-check.ts) is one more such observation, sourced
// `probed`: one that gets through clears a refusal the same way, so a model
// whose key the owner fixed does not stay blocked until some run happens to
// try it. The catalog's own fact (what the engine or Hattera's credential
// check said) stands until a run or a check says otherwise.
import type { ModelAuth, ModelAuthCheck, ModelIdentity, PoolEntry, PoolResponse } from "../../shared/routing.ts";
import { UNKNOWN_AUTH } from "../../shared/routing.ts";
import { NOTHING_KNOWN, reportedAs, type StandsFor } from "./model-identity.ts";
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

type AuthRun = Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "modelIdentity" | "requested" | "updatedAt">;

type Shown = { outcome: AuthObservation["outcome"]; reported: { model: string; identity: ModelIdentity } | null };

/** What a run showed about sign-in for the name it was asked for, or null
 * when nothing. A run that succeeded under a name shows that the name works
 * on that account, whatever answered and whoever made it; `reported` is what
 * answered, for other names of that model. Failing on sign-in is about the
 * name alone. An engine that reports the model of the name got through before
 * the run ended. */
function observation(run: AuthRun, standsFor: StandsFor): Shown | null {
  if (run.status === "failed" && run.failureClass === AUTH_FAILURE_CLASS) return { outcome: "refused", reported: null };
  const reported = run.actualSource === "engine_reported" && run.actualModel !== null ? { model: run.actualModel, identity: run.modelIdentity } : null;
  if (run.status === "succeeded" || (reported && reportedAs(run.requested.model, standsFor(run.requested), reported))) return { outcome: "signed-in", reported };
  return null;
}

/** Each model's latest sign-in observation across `runs` and the sign-in
 * checks' answers, per account. A name is refused only by what was asked for
 * under it. It gets through by that, or by a run on the account that reported
 * the very model it stands for (`standsFor`: the pool's names), and never by
 * a run that reported another. On the same instant a check's answer wins: it
 * is the newer question. */
export function observedAuth(runs: readonly AuthRun[], checks: readonly AuthCheckRecord[] = [], standsFor: StandsFor = NOTHING_KNOWN): ObservedAuth {
  const byName = new Map<string, AuthObservation>();
  const answered = new Map<string, { model: string; identity: ModelIdentity; seen: AuthObservation }[]>();
  const note = (key: ModelRef, seen: AuthObservation) => {
    const known = byName.get(modelKey(key));
    if (!known || seen.at >= known.at) byName.set(modelKey(key), seen);
  };
  for (const run of runs) {
    const shown = observation(run, standsFor);
    if (!shown) continue;
    const seen: AuthObservation = { outcome: shown.outcome, at: run.updatedAt, by: "run" };
    note(run.requested, seen);
    const { reported } = shown;
    if (!reported) continue;
    const models = answered.get(run.requested.instanceId) ?? [];
    answered.set(run.requested.instanceId, models);
    // One per model: a run says again what the one before said.
    const same = models.find((item) => item.model === reported.model && JSON.stringify(item.identity) === JSON.stringify(reported.identity));
    if (!same) models.push({ ...reported, seen });
    else if (seen.at >= same.seen.at) same.seen = seen;
  }
  for (const check of checks) {
    if (check.observed) note(check, { ...check.observed, by: "check" });
  }
  return (key) => {
    let latest = byName.get(modelKey(key)) ?? null;
    const stands = standsFor(key);
    for (const item of answered.get(key.instanceId) ?? []) {
      if ((!latest || item.seen.at > latest.at) && reportedAs(key.model, stands, item)) latest = item.seen;
    }
    return latest;
  };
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
