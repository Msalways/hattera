// Who makes a model, as far as the catalog can show it. models.dev lists a
// model under each provider that serves it and does not say who made it, so
// a listing alone proves nothing: resellers list other makers' models. What
// it does show is a maker's own provider, and what that provider lists under
// its own published ids.
//
// MAKERS is kept by hand, as presets.ts is: the catalog providers that are a
// maker's own service, checked against the bundled snapshot. A provider that
// also serves other makers' models under its own account is left out, or
// names those models in `others`. A provider that is not here is a reseller,
// or was not checked: its models have no known maker.
import type { CatalogProviders } from "./trim.ts";

interface MakerProvider {
  maker: string;
  /** Models this provider lists that somebody else made. */
  others?: readonly string[];
}

const own = (maker: string, ...providers: string[]): [string, MakerProvider][] => providers.map((provider) => [provider, { maker }]);
/** The same for services that list these models of other makers too. */
const except = (others: readonly string[], services: [string, MakerProvider][]): [string, MakerProvider][] => services.map(([provider, service]) => [provider, { ...service, others }]);

/** By models.dev provider id. */
export const MAKERS: ReadonlyMap<string, MakerProvider> = new Map<string, MakerProvider>([
  ...own("anthropic", "anthropic"),
  ...own("openai", "openai"),
  ...own("google", "google"),
  ...own("xai", "xai"),
  ...own("zai", "zai", "zhipuai", "zai-coding-plan", "zhipuai-coding-plan"),
  ...own("deepseek", "deepseek"),
  ...own("moonshotai", "moonshotai", "moonshotai-cn"),
  ...except(["DeepSeek-Flash"], own("minimax", "minimax", "minimax-cn", "minimax-coding-plan", "minimax-cn-coding-plan")),
  ...except(["zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-5-4", "deepseek-v4-1-flash-1017"], own("mistral", "mistral")),
  ...own("meta", "meta"),
  ...own("cohere", "cohere"),
  ...own("xiaomi", "xiaomi", "xiaomi-token-plan-ams", "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp"),
  ...except(["deepseek-v4.1-flash"], own("stepfun", "stepfun", "stepfun-ai")),
  ...own("upstage", "upstage"),
  ...own("inception", "inception"),
  ...own("poolside", "poolside"),
]);

/** A maker's model as its own provider lists it. */
export interface MakerModel {
  maker: string;
  /** The maker's published id, the dated one when the catalog lists both it
   * and a "(latest)" name for the same model. */
  id: string;
  /** Its catalog name without notes in brackets ("(Reasoning)"), which tell
   * modes of one model apart. */
  name: string;
  /** The shortest name of the maker's that this one adds to, or its own: a
   * mode ("Fast") and a smaller model ("Mini") are both named that way. */
  base: string;
  released: string | null;
}

/** What the catalog's list says of a maker's model, for telling its size and
 * its line (server/routing/draft.ts). Null where the list does not say. */
export interface MakerModelFacts {
  /** The maker's name for it, as the list writes it. */
  title: string;
  /** Its line (trim.ts CatalogModel.family). */
  family: string | null;
  released: string | null;
  /** The maker's list price: input plus output, in dollars per million tokens. */
  price: number | null;
}

/** What a maker's own provider says of an id: the model; `moving`, a name
 * for whatever is newest with no word on which that is; `disputed`, two
 * makers list the name; or `unlisted`. */
export type MakerLookup = MakerModel | "moving" | "disputed" | "unlisted";

export interface MakerIndex {
  /** The maker whose own service the provider is; null for any other. */
  makerOf(provider: string): string | null;
  lookup(provider: string, id: string): MakerLookup;
  /** What the list says of a maker's model, by the id `lookup` gave. */
  facts(maker: string, id: string): MakerModelFacts | null;
  /** Names that the services of two makers list, so that neither is taken for
   * its maker: one of them serves the other's model. MAKERS then needs that
   * model in `others`. */
  clashes: readonly string[];
}

const LATEST_NAME = /\s*\(latest\)|\s+latest$/i;
const LATEST_ID = /(?:^|[-._])latest$/i;
/** A name as two providers may write it: spaces, hyphens and dots aside. */
const spelled = (name: string) => plain(name).replace(/[^a-z0-9]/g, "");
const plain = (name: string) => name.replace(/\([^)]*\)/g, "").toLowerCase().replace(/[-_\s]+/g, " ").trim();

/** Whether `name` is `base` with something added. "Large 5.5" adds nothing
 * to "Large 5": the version goes on, so it is another one. */
export const addsTo = (name: string, base: string): boolean => name.startsWith(base) && !/^(?:\d|\.\d)/.test(name.slice(base.length));

function build(providers: CatalogProviders): MakerIndex {
  type Row = { id: string; full: string; released: string | null; moving: boolean; provider: string; family: string | null; price: number | null };
  const byMaker = new Map<string, Map<string, Row>>();
  for (const [provider, { maker, others }] of MAKERS) {
    const rows = byMaker.get(maker) ?? new Map<string, Row>();
    byMaker.set(maker, rows);
    for (const model of Object.values(providers[provider]?.models ?? {})) {
      if (others?.includes(model.id) || rows.has(model.id)) continue;
      const moving = LATEST_NAME.test(model.name) || LATEST_ID.test(model.id);
      rows.set(model.id, { id: model.id, full: model.name.replace(LATEST_NAME, "").trim(), released: model.release_date ?? null, moving, provider,
        family: model.family ?? null, price: model.cost?.input === undefined || model.cost.output === undefined ? null : model.cost.input + model.cost.output });
    }
  }
  const claims = new Map<string, Map<string, string>>();
  const names = new Map<string, string[]>();
  for (const [maker, rows] of byMaker) {
    for (const row of rows.values()) claims.set(spelled(row.full), (claims.get(spelled(row.full)) ?? new Map<string, string>()).set(maker, `${row.provider}/${row.id}`));
    names.set(maker, [...new Set([...rows.values()].filter((row) => !row.moving).map((row) => plain(row.full)))].filter(Boolean).sort((a, b) => a.length - b.length));
  }
  const byId = (maker: string, id: string): MakerLookup => {
    const rows = byMaker.get(maker);
    let row = rows?.get(id);
    if (!rows || !row) return "unlisted";
    if ((claims.get(spelled(row.full))?.size ?? 0) > 1) return "disputed";
    if (row.moving) {
      // The catalog lists the same model again under its fixed id.
      const { full, released } = row;
      row = released === null ? undefined : [...rows.values()].find((other) => !other.moving && other.full === full && other.released === released);
      if (!row) return "moving";
    }
    const name = plain(row.full);
    return { maker, id: row.id, name, base: names.get(maker)!.find((other) => addsTo(name, other)) ?? name, released: row.released };
  };
  return {
    makerOf: (provider) => MAKERS.get(provider)?.maker ?? null,
    lookup(provider, id) {
      const found = MAKERS.get(provider);
      return !found || found.others?.includes(id) ? "disputed" : byId(found.maker, id);
    },
    facts(maker, id) {
      const row = byMaker.get(maker)?.get(id);
      return row ? { title: row.full, family: row.family, released: row.released, price: row.price } : null;
    },
    clashes: [...claims.values()].filter((makers) => makers.size > 1).map((makers) => [...makers.values()].join(" and ")),
  };
}

const built = new WeakMap<CatalogProviders, MakerIndex>();

/** The makers' own models in a catalog, built once per loaded catalog. */
export function makerIndex(providers: CatalogProviders): MakerIndex {
  const known = built.get(providers);
  if (known) return known;
  const index = build(providers);
  built.set(providers, index);
  return index;
}
