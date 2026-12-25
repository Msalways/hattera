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

/** By models.dev provider id. */
export const MAKERS: ReadonlyMap<string, MakerProvider> = new Map<string, MakerProvider>([
  ...own("anthropic", "anthropic"),
  ...own("openai", "openai"),
  ...own("google", "google"),
  ...own("xai", "xai"),
  ...own("zai", "zai", "zhipuai", "zai-coding-plan", "zhipuai-coding-plan"),
  ...own("deepseek", "deepseek"),
  ...own("moonshotai", "moonshotai", "moonshotai-cn"),
  ...own("minimax", "minimax", "minimax-cn", "minimax-coding-plan", "minimax-cn-coding-plan"),
  ["mistral", { maker: "mistral", others: ["zai-glm-5-2", "zai-glm-5-3"] }],
  ...own("meta", "meta"),
  ...own("cohere", "cohere"),
  ...own("xiaomi", "xiaomi", "xiaomi-token-plan-ams", "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp"),
  ...own("stepfun", "stepfun", "stepfun-ai"),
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

/** What a maker's own provider says of an id: the model; `moving`, a name
 * for whatever is newest with no word on which that is; `disputed`, two
 * makers list the name; or `unlisted`. */
export type MakerLookup = MakerModel | "moving" | "disputed" | "unlisted";

export interface MakerIndex {
  /** The maker whose own service the provider is; null for any other. */
  makerOf(provider: string): string | null;
  lookup(provider: string, id: string): MakerLookup;
}

const LATEST_NAME = /\s*\(latest\)|\s+latest$/i;
const LATEST_ID = /(?:^|[-._])latest$/i;
const plain = (name: string) => name.replace(/\([^)]*\)/g, "").toLowerCase().replace(/[-_\s]+/g, " ").trim();

/** Whether `name` is `base` with something added. "Large 5.5" adds nothing
 * to "Large 5": the version goes on, so it is another one. */
export const addsTo = (name: string, base: string): boolean => name.startsWith(base) && !/^(?:\d|\.\d)/.test(name.slice(base.length));

function build(providers: CatalogProviders): MakerIndex {
  type Row = { id: string; full: string; released: string | null; moving: boolean };
  const byMaker = new Map<string, Map<string, Row>>();
  for (const [provider, { maker, others }] of MAKERS) {
    const rows = byMaker.get(maker) ?? new Map<string, Row>();
    byMaker.set(maker, rows);
    for (const model of Object.values(providers[provider]?.models ?? {})) {
      if (others?.includes(model.id) || rows.has(model.id)) continue;
      const moving = LATEST_NAME.test(model.name) || LATEST_ID.test(model.id);
      rows.set(model.id, { id: model.id, full: model.name.replace(LATEST_NAME, "").trim(), released: model.release_date ?? null, moving });
    }
  }
  const makersOfName = new Map<string, Set<string>>();
  const names = new Map<string, string[]>();
  for (const [maker, rows] of byMaker) {
    const mine = [...new Set([...rows.values()].filter((row) => !row.moving).map((row) => plain(row.full)))].filter(Boolean).sort((a, b) => a.length - b.length);
    names.set(maker, mine);
    for (const name of mine) makersOfName.set(name, (makersOfName.get(name) ?? new Set()).add(maker));
  }
  return {
    makerOf: (provider) => MAKERS.get(provider)?.maker ?? null,
    lookup(provider, id) {
      const found = MAKERS.get(provider);
      const rows = found && byMaker.get(found.maker);
      if (!rows || found.others?.includes(id)) return "disputed";
      let row = rows.get(id);
      if (!row) return "unlisted";
      if (row.moving) {
        // The catalog lists the same model again under its fixed id.
        const { full, released } = row;
        row = released === null ? undefined : [...rows.values()].find((other) => !other.moving && other.full === full && other.released === released);
        if (!row) return "moving";
      }
      const name = plain(row.full);
      if ((makersOfName.get(name)?.size ?? 0) > 1) return "disputed";
      return { maker: found.maker, id: row.id, name, base: names.get(found.maker)!.find((other) => addsTo(name, other)) ?? name, released: row.released };
    },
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
