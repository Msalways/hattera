// Who made a piece of work, and whether a reviewer is somebody else (owner
// decision A13, rules 2 and 3: a result counts only when something the work
// could not change checked it, and a reviewer is always a different model).
//
// - A maker is every run that took part in making the work: the runs of its
//   lineage (what it redoes or reworks, a group's slices) and the runs they
//   delegated to. Its bot and its model never review that work.
// - Models are compared by what the engines reported. A listed name can
//   stand for another model (an alias), so a name is taken as the exact model
//   its engine last reported for it on that account. Ids are never rewritten.
// - Two ids that differ do not prove two models: one engine reports the
//   provider's own id, another the value it was configured with. So two
//   models count as different only when their vendors are known and differ,
//   or when one engine reported two different ids. Everything else is not
//   known, and not known is never independent.
//
// Hattera has no single identity for a model yet. When it does, one function,
// `sameModel(a, b)`, answers yes, no or not known, and `compareModels` below
// is to be replaced by it; nothing else here compares ids.
import type { DatabaseSync } from "node:sqlite";

import type { PoolEntry } from "../../shared/routing.ts";
import type { Run, RunStore } from "./runs.ts";

/** Whether a review was done by somebody else than the work's makers.
 * `unconfirmed`: not known, which never counts as independent. */
export type Independence = "independent" | "same" | "unconfirmed";

export interface ModelName {
  instanceId: string;
  model: string;
}

/** One side's model: the names it was asked for by, and every exact model
 * its engine reported, or the names are known to stand for. */
export interface ModelIdentity {
  asked: readonly ModelName[];
  exact: readonly string[];
  /** Who serves it, as the pool says; null when not known. */
  vendor: string | null;
  /** The engine driver it runs on; null when not known. */
  driver: string | null;
}

/** What the pool and the engines say of a listed name. */
export type NameFacts = (name: ModelName) => { vendor: string | null; driver: string | null };
const NO_FACTS: NameFacts = () => ({ vendor: null, driver: null });

export const factsOf = (world: { pool: { entries: readonly EntryModel[] }; engines: readonly { instanceId: string; driverKind: string }[] }): NameFacts => (name) => ({
  vendor: world.pool.entries.find((entry) => sameName(entry, name))?.vendor ?? null,
  driver: world.engines.find((engine) => engine.instanceId === name.instanceId)?.driverKind ?? null,
});

/** One run that took part in making the work. */
export interface Maker extends ModelIdentity {
  runId: string;
  botId: string | null;
}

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

/** The models a run ran on, over all its turns. `reported`: its own engine
 * said so, rather than an earlier run of the same name. */
export function modelsOfRun(db: DatabaseSync, runs: Pick<RunStore, "segments">, run: Run, facts: NameFacts = NO_FACTS): ModelIdentity & { reported: boolean } {
  const turns = runs.segments.list(run.id);
  const reported = new Set(turns.filter((turn) => turn.actualSource === "engine_reported" && turn.modelActual !== null).map((turn) => turn.modelActual!));
  if (run.actualSource === "engine_reported" && run.actualModel !== null) reported.add(run.actualModel);
  const first: ModelName = { instanceId: run.requested.instanceId, model: run.requested.model };
  const asked = [first, ...turns.map((turn) => ({ instanceId: turn.instanceId, model: turn.modelRequested })),
    // A switch the engine took without naming the model is the id it was sent.
    ...(run.actualSource === "switch_acknowledged" && run.actualModel !== null ? [{ instanceId: run.requested.instanceId, model: run.actualModel }] : [])]
    .filter((name, index, all) => all.findIndex((other) => sameName(other, name)) === index);
  const known = asked.map((name) => standsFor(db, name)).filter((model): model is string => model !== null);
  return { asked, exact: reported.size ? [...reported] : [...new Set(known)], ...facts(first), reported: reported.size > 0 };
}

const sameName = (a: ModelName, b: ModelName) => a.instanceId === b.instanceId && a.model === b.model;

/** Whether two models are one, as far as is known (see the file comment:
 * the future `sameModel`). */
export function compareModels(maker: ModelIdentity, reviewer: ModelIdentity): Independence {
  const shared = (a: readonly string[], b: readonly string[]) => a.some((model) => b.includes(model));
  const names = (side: ModelIdentity) => side.asked.map((name) => name.model);
  if (shared(maker.exact, reviewer.exact)) return "same";
  const oneEngine = (maker.driver !== null && maker.driver === reviewer.driver) || maker.asked.some((name) => reviewer.asked.some((other) => other.instanceId === name.instanceId));
  if (oneEngine && maker.exact.length && reviewer.exact.length) return "independent";
  if (maker.asked.some((name) => reviewer.asked.some((other) => sameName(name, other)))) return "same";
  if (shared(maker.exact, names(reviewer)) || shared(names(maker), reviewer.exact)) return "same";
  const otherVendor = maker.vendor !== null && reviewer.vendor !== null && maker.vendor !== reviewer.vendor;
  // One name on two accounts: one model, unless the vendors differ, as two
  // engines may both call their own choice the same word. Then not known.
  if (shared(names(maker), names(reviewer))) return otherVendor ? "unconfirmed" : "same";
  return otherVendor ? "independent" : "unconfirmed";
}

/** Whether a reviewer's model is another than every maker's. */
export function independentOf(makers: readonly Maker[], reviewer: ModelIdentity): Independence {
  const found = makers.map((maker) => compareModels(maker, reviewer));
  return found.includes("same") ? "same" : found.includes("unconfirmed") ? "unconfirmed" : "independent";
}

export type StandsFor = (name: ModelName) => string | null;
type EntryModel = Pick<PoolEntry, "instanceId" | "model" | "vendor">;

/** Whether a review on this entry would settle what is not known yet: every
 * maker's engine reported its model, and the entry runs on that same engine,
 * which reports there too. */
export const canSettle = (makers: readonly Maker[], entry: ModelName, facts: NameFacts, reports: (name: ModelName) => boolean): boolean => {
  const { driver } = facts(entry);
  return driver !== null && makers.length > 0 && makers.every((maker) => maker.exact.length > 0 && maker.driver === driver) && reports(entry);
};

/** Whether each of these pool entries runs another model than the makers.
 * `tried`: names already found to stand for a maker's model. */
export function standingOf(entries: readonly EntryModel[], makers: readonly Maker[], exactOf: StandsFor, facts: NameFacts, tried: readonly ModelName[] = []): (name: ModelName) => Independence {
  const found = new Map(entries.map((entry) => [nameKey(entry), tried.some((name) => sameName(name, entry)) ? "same" as const : independentOf(makers, identityOfEntry(entry, exactOf, facts))]));
  return (name) => found.get(nameKey(name)) ?? "unconfirmed";
}

/** What a run that checks this work must keep out (RelatedRun.made). */
export const madeBy = (entries: readonly EntryModel[], makers: readonly Maker[], barred: (name: ModelName) => boolean): { bots: string[]; models: ModelName[] } => ({
  bots: botsOf(makers), models: entries.filter(barred).map(({ instanceId, model }) => ({ instanceId, model })),
});

const nameKey = (name: ModelName) => `${name.instanceId}\u0000${name.model}`;

/** A pool entry's model. */
const identityOfEntry = (entry: EntryModel, exactOf: StandsFor, facts: NameFacts): ModelIdentity => {
  const name = { instanceId: entry.instanceId, model: entry.model };
  const exact = exactOf(name);
  return { asked: [name], exact: exact === null ? [] : [exact], vendor: entry.vendor, driver: facts(name).driver };
};

export const botsOf = (makers: readonly Pick<Maker, "botId">[]): string[] => [...new Set(makers.map((maker) => maker.botId).filter((botId): botId is string => botId !== null))];
