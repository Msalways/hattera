// Who made a piece of work, and whether a reviewer is somebody else (owner
// decision A13, rules 2 and 3: a result counts only when something the work
// could not change checked it, and a reviewer is always a different model).
//
// - A maker is every run that took part in making the work: the runs of its
//   lineage (what it redoes or reworks, a group's slices) and the runs they
//   delegated to. Its bot and its model never review that work.
// - Models are compared by what the engines reported. A listed name can stand
//   for another model (an alias): before it runs, it is taken as the exact id
//   its engine last reported for it on that account, else the id the engine's
//   listing says it runs.
// - Two models are compared by one function (same-model.ts). What it does not
//   know is never independent.
import type { DatabaseSync } from "node:sqlite";

import type { PoolEntry } from "../../shared/routing.ts";
import type { Run, RunStore } from "./runs.ts";
import { compareTwoModels, type ModelSide } from "./same-model.ts";

/** Whether a review was done by somebody else than the work's makers.
 * `unconfirmed`: not known, which never counts as independent. */
export type Independence = "independent" | "same" | "unconfirmed";

export interface ModelName {
  instanceId: string;
  model: string;
}

/** An id an engine lists, and the exact id it says that one runs. */
export interface ListedId {
  id: string;
  resolvesTo: string;
}
/** What an engine instance's own listing says its ids run; empty when it
 * does not say. */
export type Listing = (instanceId: string) => readonly ListedId[];
export const NO_LISTING: Listing = () => [];

const aliasIn = (listing: Listing, instanceId: string, id: string): boolean | null => {
  const rows = listing(instanceId);
  if (rows.some((row) => row.id === id && row.resolvesTo !== id)) return true;
  return rows.some((row) => row.resolvesTo === id) ? false : null;
};

/** What the pool and the engines say, for a comparison. */
export interface NameFacts {
  listing: Listing;
  /** Who serves a listed name. It orders the reviewers, and never says that
   * two models differ. */
  vendorOf(name: ModelName): string | null;
}

/** One run that took part in making the work. */
export interface Maker {
  runId: string;
  botId: string | null;
  models: readonly ModelSide[];
  vendor: string | null;
}

const sameName = (a: ModelName, b: ModelName) => a.instanceId === b.instanceId && a.model === b.model;
const nameKey = (name: ModelName) => `${name.instanceId}\u0000${name.model}`;

/** The exact model a listed name stands for: what its engine reported the
 * last time it ran that name on that account; null when it never said. */
export function standsFor(db: DatabaseSync, name: ModelName): string | null {
  const row = db.prepare(`SELECT actual_model FROM runs WHERE actual_source = 'engine_reported'
    AND json_extract(requested_json, '$.instanceId') = ? AND json_extract(requested_json, '$.model') = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(name.instanceId, name.model) as { actual_model: string } | undefined;
  return row?.actual_model ?? null;
}

/** Whether a run on this name can be expected to report its model: it never
 * ran to its end, or its engine said the model the last time it did. */
export function reportsModel(db: DatabaseSync, name: ModelName): boolean {
  const row = db.prepare(`SELECT actual_source FROM runs WHERE status = 'succeeded'
    AND json_extract(requested_json, '$.instanceId') = ? AND json_extract(requested_json, '$.model') = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(name.instanceId, name.model) as { actual_source: string } | undefined;
  return row === undefined || row.actual_source === "engine_reported";
}

/** The models a run ran on, over all its turns: those its engine reported,
 * else what the names asked for stand for, not reported. */
export function modelsOfRun(db: DatabaseSync, runs: Pick<RunStore, "segments">, run: Run, listing: Listing): ModelSide[] {
  const turns = runs.segments.list(run.id);
  const seen = new Map<string, ModelSide>();
  const add = (instanceId: string, id: string, reported: boolean) => void seen.set(nameKey({ instanceId, model: id }), { instanceId, id, reported, alias: aliasIn(listing, instanceId, id) });
  for (const turn of turns) if (turn.actualSource === "engine_reported" && turn.modelActual !== null) add(turn.instanceId, turn.modelActual, true);
  if (run.actualSource === "engine_reported" && run.actualModel !== null) add(run.requested.instanceId, run.actualModel, true);
  if (seen.size) return [...seen.values()];
  for (const name of [{ instanceId: run.requested.instanceId, model: run.requested.model }, ...turns.map((turn) => ({ instanceId: turn.instanceId, model: turn.modelRequested }))]) {
    add(name.instanceId, standsFor(db, name) ?? name.model, false);
  }
  return [...seen.values()];
}

/** Whether a reviewer's models are all others than every maker's. */
export function independentOf(makers: readonly Maker[], reviewer: readonly ModelSide[]): Independence {
  const found = makers.flatMap((maker) => maker.models.flatMap((made) => reviewer.map((model) => compareTwoModels(made, model))));
  if (found.includes("same")) return "same";
  return found.length > 0 && found.every((one) => one === "different") ? "independent" : "unconfirmed";
}

type EntryModel = Pick<PoolEntry, "instanceId" | "model" | "vendor">;

/** What is known of the pool's names before one of them runs. */
export interface NamesSeen {
  /** The exact model the engine last reported for the name. */
  standsFor(name: ModelName): string | null;
  /** Whether a run on the name can be expected to report its model. */
  reports(name: ModelName): boolean;
}

/** Whether each of these pool entries would run another model than the
 * makers', as far as its engine says before it runs. `tried`: names already
 * found not to be another model for this work. */
export function standingOf(entries: readonly EntryModel[], makers: readonly Maker[], listing: Listing, seen: NamesSeen, tried: readonly ModelName[] = []): (name: ModelName) => Independence {
  const standing = (entry: EntryModel): Independence => {
    if (tried.some((name) => sameName(name, entry))) return "unconfirmed";
    const said = seen.standsFor(entry) ?? listing(entry.instanceId).find((row) => row.id === entry.model)?.resolvesTo ?? null;
    const id = said ?? entry.model;
    return independentOf(makers, [{ instanceId: entry.instanceId, id, reported: said !== null && seen.reports(entry), alias: aliasIn(listing, entry.instanceId, id) }]);
  };
  const found = new Map(entries.map((entry) => [nameKey(entry), standing(entry)]));
  return (name) => found.get(nameKey(name)) ?? "unconfirmed";
}

/** What a run that checks this work must keep out (RelatedRun.made). */
export const madeBy = (entries: readonly EntryModel[], makers: readonly Maker[], barred: (name: ModelName) => boolean): { bots: string[]; models: ModelName[] } => ({
  bots: botsOf(makers), models: entries.filter(barred).map(({ instanceId, model }) => ({ instanceId, model })),
});

export const factsOf = (world: { pool: { entries: readonly EntryModel[] }; listing?: Listing }): NameFacts => ({
  listing: world.listing ?? NO_LISTING,
  vendorOf: (name) => world.pool.entries.find((entry) => sameName(entry, name))?.vendor ?? null,
});

export const botsOf = (makers: readonly Pick<Maker, "botId">[]): string[] => [...new Set(makers.map((maker) => maker.botId).filter((botId): botId is string => botId !== null))];
