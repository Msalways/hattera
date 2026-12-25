// Which model is this: the one answer, for the pool, the record, reviews and
// the owner's "no". Nothing else compares model names.
//
// An identity is the maker and the maker's own published id (the dated one
// where the catalog links the two), with the source that established it, or
// "not known" with the reason. It is never guessed from an id's text: no
// prefix is taken off to make two ids match, except the serving provider an
// engine itself states and writes in front of its ids.
//
// What a name stands for can change (an alias moves to a newer model), so a
// run stores the identity established when its engine reported (0100), and a
// pool entry stores what its name last stood for.
import type { ModelCatalog } from "../contracts.ts";
import { addsTo, type MakerIndex } from "../model-catalog/makers.ts";
import type { KnownModel, ModelIdentity, PoolResponse, UnknownModel } from "../../shared/routing.ts";

export type SameModel = "yes" | "no" | "not-known";

export const notKnown = (why: UnknownModel["why"]): UnknownModel => ({ known: false, why });

type Option = ModelCatalog["options"][number];

/** What an engine lists, as far as identity reads it. */
export type ListedModels = Pick<ModelCatalog, "options">;

/** The id as its serving provider has it: some engines write the provider
 * they name in the option in front of it. */
const servedId = (id: string, vendor: string) => (id.startsWith(`${vendor}/`) || id.startsWith(`${vendor}:`) ? id.slice(vendor.length + 1) : id);

/** `stated`: the engine or its own listing gave this id as what runs, so it
 * is a model's id even when the catalog has not listed it yet. */
function byMaker(makers: MakerIndex, vendor: string | undefined, id: string, source: KnownModel["source"], stated: boolean): ModelIdentity {
  const maker = vendor ? makers.makerOf(vendor) : null;
  if (!vendor || maker === null) return notKnown("maker-unknown");
  const found = makers.lookup(vendor, servedId(id, vendor));
  if (found === "moving") return notKnown("alias");
  if (found === "disputed") return notKnown("maker-unknown");
  if (found === "unlisted") return stated ? { known: true, maker, id: servedId(id, vendor), name: null, base: null, released: null, source } : notKnown("not-listed");
  return { known: true, ...found, source };
}

/** The provider serving it, unless the person set that provider's address:
 * then it is their own endpoint, whatever its name. */
const vendorOf = (option: Option | undefined) => (option?.ownAddress ? undefined : option?.vendor?.trim() || undefined);

/** What one of an engine's names stands for now. */
export function identifyName(input: { listed: ListedModels | null; makers: MakerIndex; model: string }): ModelIdentity {
  const option = input.listed?.options.find((candidate) => candidate.id === input.model);
  if (!option) return notKnown("not-listed");
  const runs = option.withoutMode ?? option.resolvesTo;
  return runs
    ? byMaker(input.makers, vendorOf(option), runs, "engine-listing", true)
    : byMaker(input.makers, vendorOf(option), option.id, "maker-catalog", false);
}

/** What startRoutingSpine is given to identify runs with. */
export type IdentifyRun = (run: { instanceId: string; requested: string; reported: string | null }) => ModelIdentity;

/** What a run ran on: what its engine reported, never what was asked for. */
export function identifyRun(input: { listed: ListedModels | null; makers: MakerIndex; requested: string; reported: string | null }): ModelIdentity {
  const { reported, makers } = input;
  if (reported === null) return notKnown("not-reported");
  const options = input.listed?.options ?? [];
  const option = options.find((candidate) => candidate.id === reported) ?? options.find((candidate) => candidate.resolvesTo === reported || candidate.withoutMode === reported);
  if (option) return byMaker(makers, vendorOf(option), option.withoutMode ?? option.resolvesTo ?? option.id, "engine-reported", option.resolvesTo !== undefined);
  // An id the engine does not list. It came from the engine's provider when
  // there is only one it can have come from. One that only repeats what was
  // asked may be an alias.
  const vendors = new Set(options.map(vendorOf));
  const [vendor] = vendors.size === 1 ? vendors : [undefined];
  return byMaker(makers, vendor, reported, "engine-reported", reported !== input.requested);
}

/** Whether two identities are of one model. Modes of a model (faster, free,
 * thinking, a longer context) are the same model. Where the catalog's names
 * cannot tell a mode from another model of the maker's ("Fast" and "Mini"
 * are both added to a name), the answer is "not-known", never "no". */
export function sameModel(a: ModelIdentity, b: ModelIdentity): SameModel {
  if (!a.known || !b.known) return "not-known";
  if (a.maker !== b.maker) return "no";
  if (a.id === b.id) {
    // A maker can move an id to a newer model; the catalog then lists it
    // under another name or date.
    const moved = (left: string | null, right: string | null) => left !== null && right !== null && left !== right;
    return moved(a.name, b.name) || moved(a.released, b.released) ? "not-known" : "yes";
  }
  if (a.name === null || b.name === null || a.base === null || b.base === null) return "not-known";
  if (a.name === b.name && a.released !== null && a.released === b.released) return "yes";
  return addsTo(a.base, b.base) || addsTo(b.base, a.base) ? "not-known" : "no";
}

/** A stored identity read back; null or something else was never recorded. */
export function readIdentity(json: string | null | undefined): ModelIdentity {
  if (!json) return notKnown("not-recorded");
  const value = JSON.parse(json) as Partial<KnownModel> | null;
  return value?.known === true && typeof value.maker === "string" && typeof value.id === "string" ? value as KnownModel : value && "why" in value ? value as unknown as UnknownModel : notKnown("not-recorded");
}

/** A stored identity after the catalog has learnt more of it: an id that was
 * not listed yet gets its name, its date and its dated id. One it knew by
 * another name is left as it was: the id has moved since. */
export function learnt(identity: ModelIdentity, makers: MakerIndex): ModelIdentity {
  if (!identity.known) return identity;
  const found = makers.byId(identity.maker, identity.id);
  return typeof found === "string" || (identity.name !== null && identity.name !== found.name) ? identity : { known: true, ...found, source: identity.source };
}

/** What a name on an account stands for: the model, and the id the engine's
 * own listing says it runs, which needs no maker to be compared. */
export interface NameStandsFor {
  identity: ModelIdentity;
  resolvesTo: string | null;
}
export type StandsFor = (ref: { instanceId: string; model: string }) => NameStandsFor;
export const NOTHING_KNOWN: StandsFor = () => ({ identity: notKnown("not-recorded"), resolvesTo: null });

/** Whether what an engine reported for a run is the model a name stands for:
 * by that name's id, by the id the listing gives for it, or by identity. */
export const reportedAs = (name: string, stands: NameStandsFor, reported: { model: string; identity: ModelIdentity }): boolean =>
  reported.model === name || reported.model === stands.resolvesTo || sameModel(reported.identity, stands.identity) === "yes";

/** What the pool's names stand for. */
export function poolNames(pool: Pick<PoolResponse, "entries">): StandsFor {
  const byName = new Map(pool.entries.map((entry) => [JSON.stringify([entry.instanceId, entry.model]), { identity: entry.identity ?? notKnown("not-recorded"), resolvesTo: entry.resolvesTo ?? null }]));
  return (ref) => byName.get(JSON.stringify([ref.instanceId, ref.model])) ?? NOTHING_KNOWN(ref);
}
