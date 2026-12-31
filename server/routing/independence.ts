// Who made a piece of work, and whether a reviewer is somebody else (owner
// decision A13, rule 2: a result counts only when something the work could not
// change checked it; and of 2026-12-29: the bot, its role and its fresh chat
// make a second look, so the model that did the work may check it on another
// bot, when no other model of the work's level can).
//
// - A maker is every run that made a commit of what is reviewed, wherever it
//   made it, the run that delivered it, and those linked to them
//   (makers.ts). Its bot never reviews that work (byAnotherBot), and its model
//   only when no other can (router.ts reviewOrder).
// - Two facts are kept of each review, and never told as one: whether another
//   bot did it, which is what its verdict counts on, and whether that ran
//   another model (Independence).
// - Models are compared by their one identity (model-identity.ts): what a run
//   ran on is the identity stored for each of its turns when its engine
//   reported (0101), and what a name
//   would run is what its last run ran on and what the pool says it stands
//   for.
// - A reviewer ran another model only when `sameModel` answers "no" against
//   every maker. "not-known" is kept apart from "same", so a person reads which
//   of the two it was.
import type { DatabaseSync } from "node:sqlite";

import type { ModelIdentity, PoolEntry } from "../../shared/routing.ts";
import { hasColumn } from "../hdb/sql.ts";
import { notKnown, readIdentity, reportedAs, sameModel, type NameStandsFor, type SameModel } from "./model-identity.ts";

/** Whether a review was done by another bot on another model than the work's
 * makers. `same`: the bot or the model that did the work did it (byAnotherBot
 * says which); `unconfirmed`: not known. */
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

/** One turn of a run: on which account, the id its engine reported (null when
 * it reported none) and which model that is, as stored then. */
export interface Turn {
  instanceId: string;
  model: string | null;
  identity: ModelIdentity;
}

/** What is stored about one side of a review. */
export interface ReviewSide {
  botId: string | null;
  turns: readonly Turn[];
}

/** One run that took part in making the work. */
export interface Maker extends ReviewSide {
  runId: string;
  /** What it was asked to run on; null when the run itself is not known. */
  requested: ModelName | null;
  vendor: string | null;
}

/** Whether some of the work has a maker nobody knows: no reviewer can then be
 * known to be somebody else. */
export const someoneUnknown = (makers: readonly Pick<Maker, "runId">[]): boolean => makers.some((maker) => maker.runId === "");

/** The turns of a run, or of every run, in order. A switch the engine
 * accepted without naming the model is no report. */
export function readTurns(db: DatabaseSync, runId?: string): Map<string, Turn[]> {
  const turns = new Map<string, Turn[]>();
  const rows = db.prepare(`SELECT run_id, instance_id, CASE WHEN actual_source = 'engine_reported' THEN model_actual END AS model,
      ${hasColumn(db, "run_segments", "model_identity_json") ? "model_identity_json" : "NULL"} AS identity FROM run_segments ${runId === undefined ? "" : "WHERE run_id = ?"} ORDER BY run_id, seq`)
    .all(...(runId === undefined ? [] : [runId])) as Array<{ run_id: string; instance_id: string; model: string | null; identity: string | null }>;
  for (const row of rows) {
    const found = turns.get(row.run_id) ?? [];
    found.push({ instanceId: row.instance_id, model: row.model, identity: row.model === null ? notKnown("not-reported") : readIdentity(row.identity) });
    turns.set(row.run_id, found);
  }
  return turns;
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

/** Whether any of the makers shared a model with the other side on any turn.
 * One turn whose model is not known, or a side with no turn, leaves that
 * open. */
function sharedModel(makers: readonly Pick<ReviewSide, "turns">[], identities: readonly ModelIdentity[]): SameModel {
  const answers = new Set(makers.flatMap((maker) => maker.turns.flatMap((made) => identities.map((model) => sameModel(made.identity, model)))));
  if (answers.has("yes")) return "yes";
  return answers.has("not-known") || identities.length === 0 || makers.length === 0 || makers.some((maker) => maker.turns.length === 0) ? "not-known" : "no";
}

/** Whether another bot did the review: every maker's bot is known, and none is
 * the reviewer's. */
export const byAnotherBot = (makers: readonly Pick<ReviewSide, "botId">[], review: Pick<ReviewSide, "botId">): boolean =>
  review.botId !== null && makers.length > 0 && makers.every((maker) => maker.botId !== null && maker.botId !== review.botId);

/** The one rule on the model. Independent only when every bot is known and the reviewer's
 * is none of the makers', and `sameModel` says of every turn of them all that
 * the models differ; when it cannot tell, `unconfirmed`. The pick's own
 * "diversity met" (review_runs.diversity_json) compares names, so it is not
 * read. */
export function reviewerKind(makers: readonly ReviewSide[], review: ReviewSide): Independence {
  if (makers.some((maker) => maker.botId !== null && maker.botId === review.botId)) return "same";
  const shared = sharedModel(makers, review.turns.map((turn) => turn.identity));
  if (shared === "yes") return "same";
  return shared === "not-known" || review.botId === null || makers.some((maker) => maker.botId === null) ? "unconfirmed" : "independent";
}

/** Whether what an engine reported is the model a name on its account stands
 * for, as model-identity.ts reads it. A name fills in only where the
 * identities cannot tell: one that moved to another model names two. */
export const reportedHere = (name: string, stands: NameStandsFor, reported: { model: string; identity: ModelIdentity }): boolean =>
  sameModel(stands.identity, reported.identity) !== "no" && reportedAs(name, stands, reported);

type EntryModel = Pick<PoolEntry, "instanceId" | "model" | "vendor" | "identity" | "resolvesTo">;

/** What is known of the pool's names before one of them runs. */
export interface NamesSeen {
  /** Which model the name ran the last time its engine reported one. */
  lastRanAs(name: ModelName): ModelIdentity | null;
  /** Whether a run on the name can be expected to report its model. */
  reports(name: ModelName): boolean;
}

export const NOTHING_SEEN: NamesSeen = { lastRanAs: () => null, reports: () => true };

/** How a passed review that another bot did not do, as far as is known, reads
 * to a person. */
export const NOT_KNOWN_ANOTHER = "not known to be by another bot";

/** Whether each of these pool entries would run another model than the
 * makers', as far as is known before it runs: by what the name last ran and
 * by what the pool says it stands for now, which must agree. `tried`: names
 * already found not to be another model for this work. */
export function standingOf(entries: readonly EntryModel[], makers: readonly Maker[], seen: NamesSeen, tried: readonly ModelName[] = []): (name: ModelName) => Independence {
  const standing = (entry: EntryModel): Independence => {
    const last = seen.lastRanAs(entry);
    const now = entry.identity ?? notKnown("not-recorded");
    const shared = sharedModel(makers, last === null ? [now] : now.known ? [last, now] : [last]);
    if (shared !== "no") return shared === "yes" ? "same" : "unconfirmed";
    // No review of a maker whose bot is not known can count.
    return makers.some((maker) => maker.botId === null) || (!seen.reports(entry) || tried.some((name) => sameName(name, entry))) ? "unconfirmed" : "independent";
  };
  const found = new Map(entries.map((entry) => [nameKey(entry), standing(entry)]));
  return (name) => found.get(nameKey(name)) ?? "unconfirmed";
}

/** Whether an entry is the very name a maker ran on its account, or stands
 * for what the maker's engine reported there: the same model to keep out even
 * when nobody knows which one it is. A name never overrides what is known: one
 * that moved to another model since is that other model. */
export function ranByMaker(entry: EntryModel, makers: readonly Maker[]): boolean {
  const stands = { identity: entry.identity ?? notKnown("not-recorded"), resolvesTo: entry.resolvesTo ?? null };
  return makers.some(({ requested, turns }) => {
    const here = turns.filter((turn) => turn.instanceId === entry.instanceId);
    return here.some((turn) => turn.model !== null && reportedHere(entry.model, stands, { model: turn.model, identity: turn.identity }))
      || (requested !== null && sameName(requested, entry) && (here.length === 0 || here.some((turn) => sameModel(turn.identity, stands.identity) !== "no")));
  });
}

/** What a run that checks this work is told of who made it
 * (RelatedRun.made): the bots, and each model not known to be another, with
 * whether it is the makers' or only not known to be another. */
export const madeBy = (entries: readonly EntryModel[], makers: readonly Maker[], standing: (name: ModelName) => Independence): { bots: string[]; models: (ModelName & { unsure?: true })[] } => ({
  bots: botsOf(makers),
  models: entries.filter((entry) => standing(entry) !== "independent" || ranByMaker(entry, makers)).map((entry) => ({ instanceId: entry.instanceId, model: entry.model, ...(standing(entry) === "same" || ranByMaker(entry, makers) ? {} : { unsure: true as const }) })),
});

/** The makers of the models that did the work, as far as they are known. */
export const makerNamesOf = (makers: readonly Pick<Maker, "turns">[]): string[] =>
  [...new Set(makers.flatMap((maker) => maker.turns.flatMap(({ identity }) => (identity.known ? [identity.maker] : []))))];

export const factsOf = (world: { pool: { entries: readonly EntryModel[] } }): NameFacts => ({
  vendorOf: (name) => world.pool.entries.find((entry) => sameName(entry, name))?.vendor ?? null,
});

export const botsOf = (makers: readonly Pick<Maker, "botId">[]): string[] => [...new Set(makers.map((maker) => maker.botId).filter((botId): botId is string => botId !== null))];
