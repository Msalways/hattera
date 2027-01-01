// What Hattera learns from how work turned out: when a role's work given at a
// level keeps coming back wrong from a model, that work starts one level
// higher (router.ts afterResults), and comes back down when it goes well.
//
// Read from the match record each time and kept nowhere, so a result that is
// judged later, or a finding that is taken back, changes what is learned at the
// next read. The one thing kept is the owner's undo (learned_undone): results
// from before it no longer count.
//
// What is learned belongs to the exact model, so a new version starts with
// nothing held against it. No model, maker or kind of task is named here.
import type { DatabaseSync } from "node:sqlite";

import { LEVELS, type Level, type LearnedLevel, type PoolKey, type PoolResponse } from "../../shared/routing.ts";
import { CHECKS_FAILED_CLASS } from "./failures.ts";
import { reportedHere } from "./independence.ts";
import { matchRecord, modelsNow, type MatchEntry, type MatchFacts } from "./match-record.ts";
import { sameModel } from "./model-identity.ts";
import type { Run } from "./runs.ts";

/** Of a model's last WINDOW checked results on one kind of work, this many
 * wrong ones say it keeps failing there. */
export const WINDOW = 5;
export const MISSES = 3;
/** This many good results at the level above, and the work is tried at its own
 * level again. Each time that fails again, twice as many are needed. */
export const GOOD_BEFORE_RETRY = 3;
const MOST_GOOD_NEEDED = 24;
/** Of the misses that raised the work, those still counted when it is tried
 * again: one more then raises it at once. */
const KEPT_IN_VIEW = MISSES - 1;

/** What one checked result says of the quality of the work: wrong, good, or
 * nothing. Only a first try counts, and only what something other than the
 * worker found in the work itself: never a run that could not start or was
 * stopped, work nobody checked, minor findings, a check that gives two answers
 * on one commit, a finding that was taken back, accepted or about the brief,
 * nor a group's review, which does not say whose part was at fault. */
export function qualityOf(entry: Pick<MatchEntry, "runId" | "outcome">, run: Pick<Run, "status" | "failureClass">, facts: Pick<MatchFacts, "faultHeld">): "good" | "wrong" | null {
  const ended = run.status === "succeeded" || run.status === "completed_with_held" || (run.status === "failed" && run.failureClass === CHECKS_FAILED_CLASS);
  if (!ended) return null;
  if (entry.outcome === "passed") return "good";
  if (entry.outcome === "tests_failed" || entry.outcome === "found_wrong") return "wrong";
  if (entry.outcome === "reworked" || entry.outcome === "review_blocked") return facts.faultHeld.has(entry.runId) ? "wrong" : null;
  return null;
}

/** When the owner took back what was learned, per role, level and entry. */
export interface Undone {
  roleId: string;
  level: Level;
  key: PoolKey;
  at: number;
}

interface Result {
  entry: MatchEntry;
  /** The level the work was given at, before results raised it. */
  level: Level;
  /** The model it was kept from, when results raised it. */
  raisedFrom: PoolKey | null;
  wrong: boolean;
}

/** What is held against a model on one kind of work. */
export interface Learned {
  misses: number;
  of: number;
  /** When the result that raised it was asked for. */
  since: number;
}

const sameKey = (a: PoolKey, b: PoolKey) => a.instanceId === b.instanceId && a.model === b.model && a.variant === b.variant;

/** Follows the results in the order the work was handed out. */
function follow(results: readonly Result[], ranHere: (entry: MatchEntry) => boolean, keptFrom: (key: PoolKey) => boolean): Learned | null {
  let recent: boolean[] = [];
  let needed = GOOD_BEFORE_RETRY;
  let good = 0;
  let learned: Learned | null = null;
  for (const { entry, raisedFrom, wrong } of results) {
    if (raisedFrom) {
      if (!learned || !keptFrom(raisedFrom)) continue;
      good = wrong ? 0 : good + 1;
      if (good < needed) continue;
      learned = null;
      recent = Array.from({ length: KEPT_IN_VIEW }, () => true);
      needed = Math.min(needed * 2, MOST_GOOD_NEEDED);
    } else if (!learned && ranHere(entry)) {
      recent = [...recent, wrong].slice(-WINDOW);
      const misses = recent.filter(Boolean).length;
      if (misses === 0) needed = GOOD_BEFORE_RETRY;
      if (misses < MISSES) continue;
      learned = { misses, of: recent.length, since: entry.createdAt };
      good = 0;
    }
  }
  return learned;
}

/** What is held against an entry's model on a role's work given at a level, or
 * null. `runs` and `record` are the same runs, in any order. */
export function learnedFrom(runs: readonly Run[], record: readonly MatchEntry[], facts: MatchFacts, undone: readonly Undone[] = []): (roleId: string, level: Level, key: PoolKey) => Learned | null {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const standsNow = modelsNow(runs, facts);
  const quality = new Map(record.map((entry) => [entry.runId, qualityOf(entry, byId.get(entry.runId)!, facts)]));
  /** Another try at work that was wrong is no first try at it. */
  const triedBefore = (run: Run): boolean => {
    const seen = new Set<string>();
    for (let before = run.previousRunId; before && !seen.has(before); before = byId.get(before)?.previousRunId ?? null) {
      if (quality.get(before) === "wrong") return true;
      seen.add(before);
    }
    return false;
  };
  const kinds = new Map<string, Result[]>();
  const kind = (roleId: string, level: Level) => JSON.stringify([roleId, level]);
  for (const entry of record.toSorted((a, b) => a.createdAt - b.createdAt || (a.runId < b.runId ? -1 : 1))) {
    const run = byId.get(entry.runId)!;
    const found = quality.get(entry.runId);
    const raise = facts.learnedRaises.get(entry.runId);
    const level = raise?.from ?? facts.levels.get(entry.runId);
    if (!found || !level || !entry.roleId || triedBefore(run)) continue;
    // Given below normal with open points, before those were counted: it says
    // nothing of work that leaves nothing open.
    if (LEVELS.indexOf(level) > LEVELS.indexOf("normal") && run.brief?.brief.decisions?.length) continue;
    const at = kind(entry.roleId, level);
    kinds.set(at, [...(kinds.get(at) ?? []), { entry, level, raisedFrom: raise?.key ?? null, wrong: found === "wrong" }]);
  }
  return (roleId, level, key) => {
    const all = kinds.get(kind(roleId, level));
    if (!all) return null;
    const stands = standsNow(key);
    const ranHere = (entry: MatchEntry) => entry.variant === key.variant && (entry.instanceId !== key.instanceId ? sameModel(entry.identity, stands.identity) === "yes"
      // Without a model it belongs to the entry it was asked for by.
      : entry.reportedModel === null ? entry.requestedModel === key.model : reportedHere(key.model, stands, { model: entry.reportedModel, identity: entry.identity }));
    const isKey = (other: PoolKey) => sameKey(other, key) || (other.variant === key.variant && sameModel(standsNow(other).identity, stands.identity) === "yes");
    const since = Math.max(-Infinity, ...undone.filter((one) => one.roleId === roleId && one.level === level && isKey(one.key)).map((one) => one.at));
    return follow(all.filter(({ entry }) => entry.createdAt > since), ranHere, isKey);
  };
}

/** Everything that is learned now, for the owner: per role and level, for each
 * model in the levels, newest first. Left out while nothing above can run, as
 * the work then stays where it is. */
export function learnedNow(pool: Pick<PoolResponse, "groups" | "groupsBy" | "entries">, roleIds: readonly string[], learned: ReturnType<typeof learnedFrom>): LearnedLevel[] {
  if (pool.groupsBy !== "owner") return [];
  const runs = (key: PoolKey) => pool.entries.some((entry) => sameKey(entry, key) && entry.usable);
  return roleIds.flatMap((roleId) => LEVELS.flatMap((level) => LEVELS.flatMap((stands) => pool.groups[stands].flatMap((key) => {
    const to = LEVELS.slice(0, LEVELS.indexOf(stands)).reverse().find((above) => pool.groups[above].some(runs));
    const found = to ? learned(roleId, level, key) : null;
    return found && to ? [{ roleId, level, to, key, misses: found.misses, of: found.of, at: found.since }] : [];
  })))).sort((a, b) => b.at - a.at);
}

export interface LearnedStore {
  undone(): Undone[];
  /** The owner takes one back: results until now no longer count for it. */
  undo(what: Omit<Undone, "at">, at?: number): void;
}

export function createLearnedStore(db: DatabaseSync, now: () => number = Date.now): LearnedStore {
  return {
    undone: () => (db.prepare("SELECT * FROM learned_undone").all() as Array<{ role_id: string; level: Level; instance_id: string; model: string; variant: string; at: number }>)
      .map((row) => ({ roleId: row.role_id, level: row.level, key: { instanceId: row.instance_id, model: row.model, variant: row.variant }, at: Number(row.at) })),
    undo({ roleId, level, key }, at = now()) {
      db.prepare("INSERT OR REPLACE INTO learned_undone (role_id, level, instance_id, model, variant, at) VALUES (?, ?, ?, ?, ?, ?)").run(roleId, level, key.instanceId, key.model, key.variant, at);
    },
  };
}

/** What is learned from these runs, read from the database as it is now. */
export const learnedFromRuns = (db: DatabaseSync, runs: readonly Run[], facts: MatchFacts): ReturnType<typeof learnedFrom> => learnedFrom(runs, matchRecord(runs, facts), facts, createLearnedStore(db).undone());
