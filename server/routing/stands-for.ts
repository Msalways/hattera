// Which model an entry really is, for every screen that names one (rule 13a):
// a program's short name says nothing to a person. What says it, in this
// order: what the engine reported on the last finished run of that name, what
// its own listing says the name runs, and the identity record. When the last
// run and the listing name two different models, the run's is shown and the
// entry says so.
//
// Two names of one account that stand for the same model are one entry
// (byModel): the row that is the model's exact id where the account lists
// one, with the others as names it is also known by. A mode of a model the
// engine lists on its own (a longer context) stays an entry of its own, and
// so does the same model served by another provider.
import type { ModelCatalog } from "../contracts.ts";
import type { MakerModelFacts } from "../model-catalog/makers.ts";
import type { ModelIdentity, ShownAs } from "../../shared/routing.ts";
import { sameModel } from "./model-identity.ts";

type Option = ModelCatalog["options"][number];

/** What the public list says of a model, by its identity. */
export type FactsOf = (identity: ModelIdentity) => MakerModelFacts | null;

/** What an engine reported on the last finished run of a name. */
export interface LastRun {
  model: string;
  identity: ModelIdentity;
}

/** The model a name stands for. `id` is null while nothing says. */
export interface Stands {
  /** The exact id, in the maker's words where they are known. */
  id: string | null;
  identity: ModelIdentity;
  from: ShownAs["from"];
  disagrees: boolean;
  /** The model to tell two names by (byModel) and to place the entry by: as
   * above, but a name that is an exact id itself stays that one, whatever its
   * last run was moved to, and a report nobody can place says nothing. Null
   * when nothing does. */
  one: { id: string; identity: ModelIdentity } | null;
}

/** The mode an engine writes behind a model's id, "" for none. */
const modeOf = (option: Pick<Option, "resolvesTo" | "withoutMode"> | undefined) =>
  (option?.resolvesTo && option.withoutMode && option.resolvesTo.startsWith(option.withoutMode) ? option.resolvesTo.slice(option.withoutMode.length) : "");

/** An id as its serving provider has it, without the provider the engine
 * writes in front of it (model-identity.ts reads it the same way). */
const servedId = (id: string, vendor: string | undefined) => (vendor && (id.startsWith(`${vendor}/`) || id.startsWith(`${vendor}:`)) ? id.slice(vendor.length + 1) : id);

/** One name of an account. `options` is its engine's whole list; `listed` is
 * the identity its listing gives the name; `resolvesTo` what the pool kept of
 * the listing, for an engine that lists nothing now. */
export function standsFor(input: { model: string; options: readonly Option[]; listed: ModelIdentity; resolvesTo?: string | null; run: LastRun | null }): Stands {
  const { model, options, listed } = input;
  const option = options.find((candidate) => candidate.id === model);
  const words = (id: string, identity: ModelIdentity, mode: string) => (identity.known ? `${identity.id}${mode}` : id);
  const resolves = option?.resolvesTo ?? input.resolvesTo ?? null;
  const say = (id: string, identity: ModelIdentity, from: ShownAs["from"]): Stands => ({ id, identity, from, disagrees: false, one: { id, identity } });
  const listing = resolves !== null ? say(words(resolves, listed, modeOf(option)), listed, "listing") : listed.known ? say(listed.id, listed, "identity") : null;
  // A report that only repeats the name, or names the program's own choice,
  // says nothing about which model ran.
  const said = input.run;
  const run = said && (said.identity.known || said.model !== model) && !options.some((candidate) => candidate.id === said.model && candidate.ownChoice) ? said : null;
  if (!run) return listing ?? { id: null, identity: listed, from: null, disagrees: false, one: null };
  const ran = say(words(run.model, run.identity, modeOf(options.find((candidate) => candidate.resolvesTo === run.model))), run.identity, "run");
  const exact = resolves === null || servedId(model, option?.vendor) === resolves;
  if (!listing) return { ...ran, one: run.identity.known ? ran.one : null };
  const same = run.model === resolves ? "yes" : sameModel(run.identity, listing.identity);
  // The same model, in the listing's words. Otherwise the run's: it is what
  // ran, also where nobody can tell how the two compare.
  if (same === "yes") return { ...listing, from: "run" };
  return { ...ran, disagrees: same === "no", one: same === "no" && !exact ? ran.one : listing.one };
}

/** The entry as a screen names it. */
export function shownAs(stands: Stands, factsOf: FactsOf): ShownAs {
  const { id, identity, from, disagrees } = stands;
  if (id === null) return { name: "", exactId: null, from: null, disagrees };
  const title = identity.known ? factsOf(identity)?.title : undefined;
  const mode = identity.known && id.startsWith(identity.id) ? id.slice(identity.id.length) : "";
  return { name: title ? `${title}${mode && ` ${mode}`}` : id, exactId: id, from, disagrees };
}

export interface Named {
  model: string;
  vendor: string | undefined;
  /** The person set the provider's address: not known to be that provider. */
  ownAddress?: boolean;
  stands: Stands;
}

/** The names of an account, together where they stand for the same model,
 * each group in the order given. `id`: the model; `exact`: the name that is
 * its exact id, where there is one. */
export function byModel<T extends Named>(names: readonly T[]): { id: string; exact: T | null; names: T[] }[] {
  const idOf = ({ model, vendor, stands }: Named) => stands.one?.id ?? servedId(model, vendor);
  const groups = new Map<string, T[]>();
  for (const name of names) {
    const key = JSON.stringify([name.vendor ?? null, name.ownAddress === true, idOf(name)]);
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  return [...groups.values()].map((group) => {
    const id = idOf(group[0]!);
    return { id, exact: group.find((name) => servedId(name.model, name.vendor) === id) ?? null, names: group };
  });
}
