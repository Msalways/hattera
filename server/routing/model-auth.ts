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
import { notKnown, sameModel, type IdentityOf } from "./model-identity.ts";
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

/** What a run showed about a model's sign-in, and of which model, or null
 * when it showed nothing. Failing on sign-in refuses the model asked for.
 * Getting through is about the model that ran: the one the engine reported,
 * and the one asked for only when the engine reported none. An engine that
 * reports the model it was asked for got through before the run ended. */
function observation(run: AuthRun, identityOf: IdentityOf): { outcome: AuthObservation["outcome"]; model: string; identity: ModelIdentity } | null {
  const asked = { model: run.requested.model, identity: identityOf(run.requested) };
  if (run.status === "failed" && run.failureClass === AUTH_FAILURE_CLASS) return { outcome: "refused", ...asked };
  const ran = run.actualSource === "engine_reported" && run.actualModel !== null ? { model: run.actualModel, identity: run.modelIdentity } : null;
  if (run.status === "succeeded") return { outcome: "signed-in", ...(ran ?? asked) };
  if (ran && (ran.model === asked.model || sameModel(ran.identity, asked.identity) === "yes")) return { outcome: "signed-in", ...ran };
  return null;
}

/** Each model's latest sign-in observation across `runs` and the sign-in
 * checks' answers. Sign-in belongs to a model on an account: what one name
 * showed holds for every name of the same model on that account
 * (`identityOf`: what the pool's names stand for), and never for another
 * account. On the same instant a check's answer wins: it is the newer
 * question. */
export function observedAuth(runs: readonly AuthRun[], checks: readonly AuthCheckRecord[] = [], identityOf: IdentityOf = () => notKnown("not-recorded")): ObservedAuth {
  const byAccount = new Map<string, { model: string; identity: ModelIdentity; seen: AuthObservation }[]>();
  const note = (instanceId: string, model: string, identity: ModelIdentity, seen: AuthObservation) => {
    const known = byAccount.get(instanceId) ?? [];
    byAccount.set(instanceId, known);
    // One per name and model: a run says again what the one before said.
    const same = known.find((item) => item.model === model && (item.identity.known ? sameModel(item.identity, identity) === "yes" : !identity.known));
    if (!same) known.push({ model, identity, seen });
    else if (seen.at >= same.seen.at) same.seen = seen;
  };
  for (const run of runs) {
    const found = observation(run, identityOf);
    if (found) note(run.requested.instanceId, found.model, found.identity, { outcome: found.outcome, at: run.updatedAt, by: "run" });
  }
  for (const check of checks) {
    if (check.observed) note(check.instanceId, check.model, identityOf(check), { ...check.observed, by: "check" });
  }
  return (key) => {
    const identity = identityOf(key);
    let latest: AuthObservation | null = null;
    for (const item of byAccount.get(key.instanceId) ?? []) {
      if (item.model !== key.model && sameModel(item.identity, identity) !== "yes") continue;
      if (!latest || item.seen.at > latest.at || (item.seen.at === latest.at && item.seen.by === "check")) latest = item.seen;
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
