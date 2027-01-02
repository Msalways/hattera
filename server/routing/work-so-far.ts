// What is known of one piece of work from the runs it has had: what its checks
// said, the level that led to, and the owner's own word on how hard it is. A
// piece of work is a chain of runs that redo each other: a lead's redo, a
// review's rework, a retry on another model. A follow-up the lead rates on its
// own starts such a chain anew (asRatedNow).
import type { DatabaseSync } from "node:sqlite";

import { DEFAULT_LEVEL, isLevel, LEVELS, type Level, type PoolKey } from "../../shared/routing.ts";
import { deliveredWork } from "./assurance.ts";
import type { DelegatedResult } from "./delegate.ts";
import { failedACheck, onlyUnclear, readMatchFacts } from "./match-record.ts";
import { sameModel } from "./model-identity.ts";
import type { RouteConstraints, RouteProfile } from "./router.ts";
import type { Run, RunStore } from "./runs.ts";
import type { RoutingSpine } from "./spine.ts";
import { inTransaction } from "./transaction.ts";

const keyOfRun = (run: Pick<Run, "requested">): PoolKey => ({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "" });

/** What the router reads of a run whose result failed a check. */
const evidenceOf = (run: Pick<Run, "id" | "requested" | "modelIdentity">, level: Level): NonNullable<RouteConstraints["evidence"]> =>
  ({ runId: run.id, failed: keyOfRun(run), ...(run.modelIdentity.known ? { identity: run.modelIdentity } : {}), level });
const failedModelOf = (run: Pick<Run, "requested" | "modelIdentity">): NonNullable<RouteConstraints["failed"]>[number] =>
  ({ key: keyOfRun(run), ...(run.modelIdentity.known ? { identity: run.modelIdentity } : {}) });

/** Whether two runs were chosen for one model, on whichever account. */
const oneModel = (a: Run, b: Run): boolean => {
  const [one, other] = [keyOfRun(a), keyOfRun(b)];
  return (one.instanceId === other.instanceId && one.model === other.model && one.variant === other.variant) || sameModel(a.modelIdentity, b.modelIdentity) === "yes";
};

/** What the router is told of earlier runs of the same work. The model whose
 * result failed gets one try at fixing it (`fix`); a second failure is
 * `evidence` that the work needs a stronger one. */
export interface WorkSoFar extends Pick<RouteConstraints, "evidence" | "fix" | "failed" | "reached"> {
  /** The owner's own word on how hard the work is. It replaces what the
   * requester says, and the level that failures before it led to. */
  ownerLevel?: Level;
  /** What the requester said of the work when it was handed out, by the
   * newest run they said it of. */
  said?: Pick<RouteProfile, "level" | "levelReason">;
  /** The work as it stands was delivered and no check of it failed: what is
   * asked of it now is a change to it, not another try. */
  stands?: true;
}

/** How hard the work of these runs was, by their decisions: the hardest. */
export function levelOfRuns(spine: Pick<RoutingSpine, "routeDecisions">, runs: readonly Pick<Run, "routeDecisionId">[]): Level {
  const levels = runs.map((run) => (run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId)?.level : null) ?? DEFAULT_LEVEL);
  return LEVELS.find((level) => levels.includes(level)) ?? DEFAULT_LEVEL;
}

const strength = (level: Level) => LEVELS.indexOf(level);

/** The runs of one piece of work, oldest first: this one, those it redoes and
 * those that redo it (a lead's redo, a rework, a retry on another model). */
function sameWork(spine: { runs: Pick<RunStore, "list"> }, run: Run): Run[] {
  const all = spine.runs.list({ rootRunId: run.rootRunId });
  const work = new Set([run.id]);
  for (let before = 0; before !== work.size;) {
    before = work.size;
    for (const one of all) {
      if (one.previousRunId === null) continue;
      if (work.has(one.previousRunId)) work.add(one.id);
      else if (work.has(one.id)) work.add(one.previousRunId);
    }
  }
  return all.filter((one) => work.has(one.id)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

type Stores = Pick<RoutingSpine, "hdb" | "runs" | "routeDecisions">;

interface OwnerWord {
  level: Level;
  at: number;
}

/** The newest word of the owner's on a piece of work, whichever of its runs
 * they said it of. */
function ownerWord(db: DatabaseSync, work: readonly Pick<Run, "id">[]): OwnerWord | null {
  const read = db.prepare("SELECT level, set_at FROM run_levels WHERE run_id = ?");
  return work.flatMap(({ id }) => {
    const row = read.get(id) as { level: string; set_at: number } | undefined;
    return row && isLevel(row.level) ? [{ level: row.level, at: Number(row.set_at) }] : [];
  }).sort((a, b) => a.at - b.at).at(-1) ?? null;
}

/** The owner's word on this run's work, or null. */
export const ownerLevelOf = (spine: { hdb: Pick<RoutingSpine["hdb"], "db">; runs: Pick<RunStore, "list"> }, run: Run): Level | null => ownerWord(spine.hdb.db, sameWork(spine, run))?.level ?? null;

/** The profile of work the owner spoke on: their level in place of what the
 * requester said. */
export const asOwnerSaid = (profile: RouteProfile, level: Level | null | undefined): RouteProfile => {
  if (!level) return profile;
  const { levelReason: _reason, ...rest } = profile;
  return { ...rest, level, levelBy: "owner" };
};

/** The profile of work that is handed out again without a word on how hard it
 * is: it is as hard as it was said to be before. */
export const asSaidBefore = (profile: RouteProfile, said: WorkSoFar["said"]): RouteProfile => (profile.level || !said?.level ? profile : { ...profile, ...said });

/** What a hand-off the lead rated itself takes over from the work it follows.
 * A follow-up is a smaller piece of that work when the lead says it is easier,
 * and a new one when the work stands: it starts at its own level, not at the
 * one a failed check once took the rest to. Another try at work that failed,
 * said to be as hard as before, takes over all of it. The owner's word stands
 * either way. */
export function asRatedNow(soFar: WorkSoFar, level: Level | undefined): Omit<WorkSoFar, "stands"> & Pick<RouteConstraints, "anew"> {
  const { stands, evidence, fix, failed, reached, ...rest } = soFar;
  const easier = level !== undefined && soFar.said?.level !== undefined && strength(level) > strength(soFar.said.level);
  const own = level !== undefined && !soFar.ownerLevel && (easier || stands === true) && (evidence !== undefined || fix !== undefined || failed !== undefined || reached !== undefined);
  return own ? { ...rest, anew: true } : { ...rest, ...(evidence ? { evidence } : {}), ...(fix ? { fix } : {}), ...(failed ? { failed } : {}), ...(reached ? { reached } : {}) };
}

/** What setting a level does to this run's work now (shared/routing.ts
 * RunWork.change). A review's own level is not work the owner rates. */
export function levelChangeOf(runs: Pick<RunStore, "ended">, run: Run, level: Level | null, step: "review" | "rework" | null): "now" | "next-time" | null {
  if (run.kind !== "delegation" || !run.roleId || level === null || step === "review") return null;
  if (run.status === "queued") return "now";
  return runs.ended(run) ? "next-time" : null;
}

/** The owner's level for a run they gave it before the run started, when the
 * run was chosen for another one: it does not start, and its work is chosen
 * again. A word said later is for the next run. */
export function chosenForAnotherLevel(spine: Stores, run: Run): Level | null {
  if (run.kind !== "delegation") return null;
  const word = ownerWord(spine.hdb.db, sameWork(spine, run));
  const started = spine.runs.transitions(run.id).find((transition) => transition.toStatus === "running")?.at;
  if (!word || (started !== undefined && word.at > started)) return null;
  const profile = run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId)?.profile : undefined;
  return profile && !(profile.levelBy === "owner" && profile.level === word.level) ? word.level : null;
}

/** The owner says how hard a run's work is, or takes it back with null. */
export function setOwnerLevel(spine: Stores & Pick<RoutingSpine, "chains">, runId: string, level: Level | null, now: number = Date.now()): { ok: true; run: Run } | { ok: false; status: 404 | 409; error: string } {
  const run = spine.runs.get(runId);
  if (!run) return { ok: false, status: 404, error: `There is no run ${runId}.` };
  const decided = run.routeDecisionId ? spine.routeDecisions.get(run.routeDecisionId)?.level ?? null : null;
  if (levelChangeOf(spine.runs, run, decided, spine.chains.stepOf(run.id)?.step ?? null) === null) {
    return { ok: false, status: 409, error: spine.runs.ended(run) || run.status === "queued" ? `Run ${runId} has no level to set: no level was decided for its work.` : `Run ${runId} is ${run.status}: a level can be set before it starts or after it ends.` };
  }
  inTransaction(spine.hdb.db, () => {
    const forget = spine.hdb.db.prepare("DELETE FROM run_levels WHERE run_id = ?");
    for (const { id } of sameWork(spine, run)) forget.run(id);
    if (level) spine.hdb.db.prepare("INSERT INTO run_levels (run_id, level, set_at) VALUES (?, ?, ?)").run(runId, level, now);
  });
  return { ok: true, run };
}

/** What the checks of this work say so far, by the outcome record and never
 * by a worker's word: the newest failure that has not moved the work yet, by
 * the run that failed it, and whether its model may still fix it; every model
 * that failed one and is not to try again; and the level earlier
 * failures took the work to, which a run that ended for another reason does
 * not lose. `sentBackNow`: its lead, who was its reader, asks for it again
 * because it is not what was asked; that counts like any check it failed. */
export function workSoFar(spine: Stores, asked: Run, sentBackNow = false): WorkSoFar {
  const run = sentBackNow ? { ...asked, leadRead: "sent_back" as const } : asked;
  const facts = readMatchFacts(spine.hdb.db);
  // A check that says only that the brief can be read two ways is no failure of
  // the work: a stronger model reads the same line.
  const sentBack = spine.hdb.db.prepare(`SELECT 1 FROM review_runs v WHERE v.reviewed_run_id = ? AND v.step = 'review' AND v.outcome IN ('rework', 'blocked')
    AND NOT ${onlyUnclear("f.review_run_id = v.run_id")} LIMIT 1`);
  const all = sameWork(spine, run).map((one) => (one.id === run.id ? run : one)).map((one) => ({ run: one, decision: one.routeDecisionId ? spine.routeDecisions.get(one.routeDecisionId) : null }));
  // From the newest follow-up the lead rated on its own.
  const own = all.findLast(({ decision }) => decision?.constraints.anew)?.run.routeDecisionId;
  const work = own ? all.slice(all.findIndex((item) => item.run.routeDecisionId === own)) : all;
  const levelOf = (item: (typeof work)[number]) => item.decision?.level ?? DEFAULT_LEVEL;
  const owner = ownerWord(spine.hdb.db, all.map((item) => item.run));
  // The owner's word stands over what the checks before it led to.
  const since = (item: (typeof work)[number]) => owner === null || item.run.createdAt >= owner.at;
  const moved = work.filter(since).filter(({ decision }) => decision?.constraints.evidence?.failed || decision?.constraints.reached).map(levelOf);
  const reached = moved.sort((a, b) => strength(a) - strength(b))[0];
  const failures = work.filter((item) => failedACheck(item.run, facts, sentBack.get(item.run.id) !== undefined));
  const stood = (item: (typeof work)[number]) => item.run.status === "succeeded" && item.run.reviewState !== "pending" && item.run.reviewState !== "blocked"
    && deliveredWork(item.run.result as DelegatedResult | null) && !failures.includes(item);
  const last = work.at(-1);
  const stands = last !== undefined && stood(last);
  // What failed before work that stands is settled: what follows counts its own.
  const open = work.slice(work.findLastIndex(stood) + 1);
  // One that failed below the level the work has reached has moved it already.
  const newest = failures.filter((item) => since(item) && open.includes(item) && (reached === undefined || strength(levelOf(item)) <= strength(reached))).at(-1);
  // The first failure since the work last moved: the model that did it fixes
  // it. The second, whoever made that fix, moves the work. A run that goes on
  // from the one that moved it carries the same evidence.
  const movedBy = work.findLast(({ decision }) => decision?.constraints.evidence?.failed)?.decision?.constraints.evidence?.runId;
  const here = movedBy === undefined ? work : work.slice(work.findIndex(({ decision }) => decision?.constraints.evidence?.runId === movedBy));
  const fixes = newest !== undefined && failures.filter((item) => since(item) && open.includes(item) && here.includes(item)).length === 1;
  // A model may try again when it fixes its own work, or did so before.
  const mayTry = (item: (typeof work)[number]) => (fixes && oneModel(item.run, newest.run)) || work.slice(work.indexOf(item) + 1).some((later) => stood(later) && oneModel(later.run, item.run));
  const others = failures.filter((item) => !mayTry(item));
  const said = all.map(({ decision }) => decision?.profile).filter((profile) => profile?.level && profile.levelBy !== "owner").at(-1);
  return {
    ...(newest ? { [fixes ? "fix" : "evidence"]: evidenceOf(newest.run, levelOf(newest)) } : {}),
    ...(others.length ? { failed: others.map((item) => failedModelOf(item.run)) } : {}),
    ...(reached ? { reached } : {}),
    ...(owner ? { ownerLevel: owner.level } : {}),
    ...(said?.level ? { said: { level: said.level, ...(said.levelReason ? { levelReason: said.levelReason } : {}) } } : {}),
    ...(stands ? { stands } : {}),
  };
}
