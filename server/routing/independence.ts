// Who made a piece of work, and whether a reviewer is somebody else (owner
// decision A13, rules 2 and 3: a result counts only when something the work
// could not change checked it, and a reviewer is always a different model).
//
// - A maker is every run whose work is in what is reviewed: the runs of its
//   lineage (what it redoes or reworks, a group's slices), the runs they
//   delegated to, the runs that worked in the same work copy before it, linked
//   to it or not, and those merged into it (review-chain.ts makersOf). Its bot
//   and its model never review that work.
// - Models are compared by their one identity (model-identity.ts): what a run
//   ran on is the identity stored when its engine reported, and what a name
//   would run is what its last run ran on and what the pool says it stands
//   for.
// - A reviewer is somebody else only when `sameModel` answers "no" against
//   every maker. "not-known" never counts as another model, and is kept apart
//   from "same", so a person reads which of the two it was.
import type { DatabaseSync } from "node:sqlite";

import type { ModelIdentity, PoolEntry } from "../../shared/routing.ts";
import { notKnown, readIdentity, reportedAs, sameModel } from "./model-identity.ts";
import type { Run, RunStore } from "./runs.ts";

/** Whether a review was done by somebody else than the work's makers.
 * `unconfirmed`: not known, which never counts as independent. */
export type Independence = "independent" | "same" | "unconfirmed";

export interface ModelName {
  instanceId: string;
  model: string;
}

/** What the pool says of a name, to order the reviewers. */
export interface NameFacts {
  /** Who serves a listed name. It never says that two models differ. */
  vendorOf(name: ModelName): string | null;
}

/** A model a run ran on: the name asked for, the id its engine reported (the
 * name itself when it reported none), and which model that is. */
export interface RanModel {
  instanceId: string;
  asked: string;
  id: string;
  identity: ModelIdentity;
}

/** One run that took part in making the work. */
export interface Maker {
  runId: string;
  botId: string | null;
  models: readonly RanModel[];
  vendor: string | null;
}

const sameName = (a: ModelName, b: ModelName) => a.instanceId === b.instanceId && a.model === b.model;
const nameKey = (name: ModelName) => `${name.instanceId}\u0000${name.model}`;

/** Which model a name ran the last time its engine reported one for it on
 * that account; null when it never did, or did before that was stored. */
export function lastRanAs(db: DatabaseSync, name: ModelName): ModelIdentity | null {
  const row = db.prepare(`SELECT model_identity_json FROM runs WHERE actual_source = 'engine_reported'
    AND json_extract(requested_json, '$.instanceId') = ? AND json_extract(requested_json, '$.model') = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(name.instanceId, name.model) as { model_identity_json: string | null } | undefined;
  return row?.model_identity_json ? readIdentity(row.model_identity_json) : null;
}

/** Whether a run on this name can be expected to report its model: it never
 * ran to its end, or its engine said the model the last time it did. */
export function reportsModel(db: DatabaseSync, name: ModelName): boolean {
  const row = db.prepare(`SELECT actual_source FROM runs WHERE status = 'succeeded'
    AND json_extract(requested_json, '$.instanceId') = ? AND json_extract(requested_json, '$.model') = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(name.instanceId, name.model) as { actual_source: string } | undefined;
  return row === undefined || row.actual_source === "engine_reported";
}

/** The models a run ran on, over all its turns. The run holds the identity of
 * the one its engine reported last; another one an earlier turn reported has
 * none stored, so it is not known, and neither is that of a turn whose engine
 * reported none. */
export function modelsOfRun(runs: Pick<RunStore, "segments">, run: Run): RanModel[] {
  const { instanceId, model } = run.requested;
  const found: RanModel[] = [{ instanceId, asked: model, id: run.actualModel ?? model, identity: run.modelIdentity }];
  for (const turn of runs.segments.list(run.id)) {
    const reported = turn.actualSource === "engine_reported" ? turn.modelActual : null;
    if (reported !== null && found.some((one) => one.instanceId === turn.instanceId && one.id === reported)) continue;
    found.push({ instanceId: turn.instanceId, asked: turn.modelRequested, id: reported ?? turn.modelRequested, identity: notKnown(reported === null ? "not-reported" : "not-recorded") });
  }
  return found;
}

/** Whether a reviewer's models are all others than every maker's. */
export function independentOf(makers: readonly Maker[], reviewer: readonly ModelIdentity[]): Independence {
  const found = makers.flatMap((maker) => maker.models.flatMap((made) => reviewer.map((model) => sameModel(made.identity, model))));
  if (found.includes("yes")) return "same";
  return found.length > 0 && found.every((one) => one === "no") ? "independent" : "unconfirmed";
}

type EntryModel = Pick<PoolEntry, "instanceId" | "model" | "vendor" | "identity" | "resolvesTo">;

/** What is known of the pool's names before one of them runs. */
export interface NamesSeen {
  /** Which model the name ran the last time its engine reported one. */
  lastRanAs(name: ModelName): ModelIdentity | null;
  /** Whether a run on the name can be expected to report its model. */
  reports(name: ModelName): boolean;
}

export const NOTHING_SEEN: NamesSeen = { lastRanAs: () => null, reports: () => true };

const REVIEWED_WORK = `WITH passed AS (SELECT chain_id FROM review_runs WHERE step = 'review' AND outcome = 'passed' AND independence = 'independent')
  SELECT id AS run_id FROM review_chains WHERE group_id IS NULL AND id IN passed
  UNION SELECT run_id FROM review_group_runs WHERE chain_id IN passed
  UNION SELECT run_id FROM review_runs WHERE step = 'rework' AND chain_id IN passed`;

/** The runs whose work passed a review stored as independent. */
export function independentlyReviewedRuns(db: DatabaseSync): Set<string> {
  // A hattera.db from before 0099 stored of no review who did it.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('review_runs') WHERE name = 'independence'").get()) return new Set();
  return new Set((db.prepare(REVIEWED_WORK).all() as { run_id: string }[]).map((row) => row.run_id));
}

/** Whether the run's review passed, and one stored as independent did. */
export const independentlyReviewed = (db: DatabaseSync, run: Pick<Run, "id" | "reviewState">): boolean =>
  run.reviewState === "passed" && db.prepare(`SELECT 1 FROM (${REVIEWED_WORK}) WHERE run_id = ?`).get(run.id) !== undefined;

/** How a passed review from before 0099, of which nobody stored who did it,
 * reads to a person. */
export const NOT_KNOWN_INDEPENDENT = "not known to be independent";

/** Whether each of these pool entries would run another model than the
 * makers', as far as is known before it runs: by what the name last ran and
 * by what the pool says it stands for now, which must agree. `tried`: names
 * already found not to be another model for this work. */
export function standingOf(entries: readonly EntryModel[], makers: readonly Maker[], seen: NamesSeen, tried: readonly ModelName[] = []): (name: ModelName) => Independence {
  const standing = (entry: EntryModel): Independence => {
    const last = seen.lastRanAs(entry);
    const now = entry.identity ?? notKnown("not-recorded");
    const found = independentOf(makers, last === null ? [now] : now.known ? [last, now] : [last]);
    return found === "independent" && (!seen.reports(entry) || tried.some((name) => sameName(name, entry))) ? "unconfirmed" : found;
  };
  const found = new Map(entries.map((entry) => [nameKey(entry), standing(entry)]));
  return (name) => found.get(nameKey(name)) ?? "unconfirmed";
}

/** Whether an entry is the very name a maker ran on its account, or stands
 * for what the maker's engine reported there: the same model to keep out even
 * when nobody knows which one it is. */
export const ranByMaker = (entry: EntryModel, makers: readonly Maker[]): boolean => makers.some((maker) => maker.models.some((made) =>
  made.instanceId === entry.instanceId && (made.asked === entry.model
    || reportedAs(entry.model, { identity: entry.identity ?? notKnown("not-recorded"), resolvesTo: entry.resolvesTo ?? null }, { model: made.id, identity: made.identity }))));

/** What a run that checks this work must keep out (RelatedRun.made), each
 * model with whether it is the makers' or only not known to be another. */
export const madeBy = (entries: readonly EntryModel[], makers: readonly Maker[], standing: (name: ModelName) => Independence, barred: (entry: EntryModel) => boolean): { bots: string[]; models: (ModelName & { unsure?: true })[] } => ({
  bots: botsOf(makers),
  models: entries.filter(barred).map((entry) => ({ instanceId: entry.instanceId, model: entry.model, ...(standing(entry) === "same" || ranByMaker(entry, makers) ? {} : { unsure: true as const }) })),
});

export const factsOf = (world: { pool: { entries: readonly EntryModel[] } }): NameFacts => ({
  vendorOf: (name) => world.pool.entries.find((entry) => sameName(entry, name))?.vendor ?? null,
});

export const botsOf = (makers: readonly Pick<Maker, "botId">[]): string[] => [...new Set(makers.map((maker) => maker.botId).filter((botId): botId is string => botId !== null))];
