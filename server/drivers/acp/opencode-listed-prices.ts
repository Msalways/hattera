// Model prices as OpenCode itself lists them, for OpenCode 2, whose ACP
// model list carries names and ids but no prices. Two sources, both
// models.dev's catalog and both `provider-listed`:
// - OpenCode's own catalog file, read only: OPENCODE_MODELS_PATH when the
//   process has it, else `<xdg cache>/opencode/models.json`
//   (openCodeCatalogCachePath) in the environment OpenCode runs with. Dated
//   by its modification time.
// - Hattera's own copy of models.dev (server/model-catalog), dated by its
//   `updatedAt`. It trims models.dev, so it lacks some of what OpenCode's
//   file lists: deprecated models, models without tool calling or text
//   input, any provider or model with a `{` or `}` in its data, provider ids
//   outside [a-z0-9._-], and a cost with only one of input and output. For
//   those the file is the only source. It is not used when the process has
//   OPENCODE_MODELS_PATH: OpenCode then reads that file and nothing else, so
//   models.dev may not describe its models.
// For each model the fresher source that lists it wins (the file on a tie),
// and the price carries that source's date as `asOf`, so a free price on old
// data expires (FREE_PRICE_MAX_AGE_MS).
//
// Freshness, as far as this repository can tell: OpenCode's models-dev.ts is
// not vendored here (third_party/opencode holds only its licence; no
// node_modules copy). The adaptation notes in server/model-catalog/catalog.ts,
// taken from its source at commit 2fa3363c, say OpenCode refreshes the file
// from models.dev on its own schedule, with OPENCODE_DISABLE_MODELS_FETCH to
// turn that off. That is not verified against the versions people run, and
// Hattera's catalog probe stops OpenCode right after session/new, so a
// refresh it started may not finish. Hattera's own copy is the process's one
// store (server/model-catalog/process-catalog.ts): the newest of its own
// cache, OpenCode's default-path file and the bundled snapshot, and on a
// personal install Hattera refreshes it from models.dev about twice a day
// (server/model-catalog/refresher.ts), then lists OpenCode's models again so
// their prices carry the new date.
//
// Mapping, as OpenCode resolves a `providerID/modelID` reference: the
// provider is the text before the first `/` and the model is all the rest
// (an OpenRouter model id has slashes of its own). The price is
// `catalog[providerID].models[modelID].cost`, looked up by exact key in
// either source: input and output both 0 is free, any other pair of
// non-negative numbers is metered at that many US dollars per million
// tokens.
//
// The owner's own price comes first: a `cost` the owner set for a model in
// their OpenCode config (provider.<providerID>.models.<modelID>.cost, the
// shape OpenCode reads), from every config OpenCode reads, in its order and
// merged as it merges them (opencode-config.ts). That price is the owner's
// (source `owner`), wins over both listed sources, and carries no date, so a
// free price the owner set never expires.
//
// Nothing is guessed. A model neither source lists, a file that is missing,
// unreadable, too large or not shaped as models.dev's catalog, and a model
// whose cost is absent or malformed all give no price (unknown). The model's
// id text is never read for a price.
import { readFileSync, statSync } from "node:fs";

import type { ModelPrice } from "../../../shared/routing.ts";
import { CATALOG_MAX_BYTES, catalogModelCost, openCodeCatalogCachePath, type ModelCatalog as ModelsDevCatalog } from "../../model-catalog/catalog.ts";
import { processModelCatalog } from "../../model-catalog/process-catalog.ts";
import { baseUrlInEnv } from "../catalog-vendor.ts";
import { openCodeConfigs } from "./opencode-config.ts";

/** OpenCode's price for one model it offers, by its `providerID/modelID`
 * reference; undefined when OpenCode's catalog file does not say. */
export type OpenCodeListedPrice = (id: string) => ModelPrice | undefined;

/** The models catalog file an OpenCode process run with `env` reads. */
export function openCodeModelsPath(env: Record<string, string | undefined>): string {
  return env.OPENCODE_MODELS_PATH?.trim() || openCodeCatalogCachePath(env);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const price = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Every model's cost in one catalog file, keyed by `providerID/modelID`. */
function costsIn(text: string): Map<string, { input: number; output: number }> {
  const costs = new Map<string, { input: number; output: number }>();
  let catalog: unknown;
  try {
    catalog = JSON.parse(text);
  } catch {
    return costs;
  }
  if (!isRecord(catalog)) return costs;
  for (const [providerId, provider] of Object.entries(catalog)) {
    // A provider id with a slash could never be the part before the first one.
    if (providerId.includes("/") || !isRecord(provider) || !isRecord(provider.models)) continue;
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (!isRecord(model) || !isRecord(model.cost)) continue;
      const input = price(model.cost.input);
      const output = price(model.cost.output);
      if (input !== undefined && output !== undefined) costs.set(`${providerId}/${modelId}`, { input, output });
    }
  }
  return costs;
}

// The file is models.dev's whole catalog (megabytes): parse it once per
// version of the file, and keep only the costs.
let memo: { key: string; costs: Map<string, { input: number; output: number }> } | null = null;

/** Hattera's models.dev catalog (server/model-catalog), the process's one
 * store: provider key variables and prices. Never fetched here; the
 * refresher keeps it fresh. */
export function hatteraModelsDevCatalog(): ModelsDevCatalog {
  return processModelCatalog().get();
}

export type ModelsDevSource = () => Pick<ModelsDevCatalog, "updatedAt" | "providers">;
let modelsDev: ModelsDevSource = hatteraModelsDevCatalog;

/** Where Hattera's models.dev catalog comes from; null restores the store
 * (tests give a fixture). */
export function setOpenCodeModelsDevSource(source: ModelsDevSource | null): void {
  modelsDev = source ?? hatteraModelsDevCatalog;
}

interface Dated {
  asOf: number;
  cost: (id: string) => { input: number; output: number } | undefined;
}

/** OpenCode's catalog file, as an OpenCode process run with `env` reads it. */
function fromFile(env: Record<string, string | undefined>): Dated | undefined {
  const path = openCodeModelsPath(env);
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > CATALOG_MAX_BYTES) return undefined;
    const key = `${path}\u0000${stat.mtimeMs}\u0000${stat.size}`;
    if (memo?.key !== key) memo = { key, costs: costsIn(readFileSync(path, "utf8")) };
    const { costs } = memo;
    return { asOf: Math.floor(stat.mtimeMs), cost: (id) => costs.get(id) };
  } catch {
    return undefined;
  }
}

/** Hattera's models.dev catalog, unless the process reads its own file. */
function fromModelsDev(env: Record<string, string | undefined>): Dated | undefined {
  if (env.OPENCODE_MODELS_PATH?.trim()) return undefined;
  let catalog: ReturnType<ModelsDevSource>;
  try {
    catalog = modelsDev();
  } catch {
    return undefined;
  }
  const asOf = Date.parse(catalog.updatedAt);
  if (Number.isNaN(asOf)) return undefined;
  return {
    asOf,
    cost: (id) => {
      const separator = id.indexOf("/");
      if (separator <= 0) return undefined;
      return catalogModelCost(catalog, id.slice(0, separator), id.slice(separator + 1));
    },
  };
}

/** OpenCode's listed prices for an OpenCode process run with `env`: per
 * model, from the fresher of its catalog file and Hattera's models.dev
 * catalog that lists it (source `provider-listed`, dated by that source).
 * Both are read again on every call. */
export function openCodeListedPrices(env: Record<string, string | undefined>): OpenCodeListedPrice {
  const sources = [fromFile(env), fromModelsDev(env)].filter((source): source is Dated => source !== undefined);
  return (id) => {
    let best: { asOf: number; cost: { input: number; output: number } } | undefined;
    for (const source of sources) {
      const cost = source.cost(id);
      // The file comes first, so it wins a tie: it is what OpenCode reads.
      if (cost && (!best || source.asOf > best.asOf)) best = { asOf: source.asOf, cost };
    }
    if (!best) return undefined;
    const { asOf, cost } = best;
    return cost.input === 0 && cost.output === 0
      ? { basis: "free", source: "provider-listed", asOf }
      : { basis: "metered", usdPerMTok: { input: cost.input, output: cost.output }, source: "provider-listed", asOf };
  };
}

/** The prices the owner set in their OpenCode config for an OpenCode
 * process run with `env` in `cwd` (`projectConfig` false when project config
 * is off): per `providerID/modelID`, the model's `cost` from every config
 * OpenCode reads, later ones overriding earlier ones field by field. A cost
 * missing input or output, or with a value that is not a non-negative
 * number, gives no price. Source `owner`, undated: it never expires. Read
 * again on every call. */
export function openCodeOwnerPrices(env: Record<string, string | undefined>, cwd: string, projectConfig: boolean): OpenCodeListedPrice {
  const costs = new Map<string, Record<string, unknown>>();
  for (const config of openCodeConfigs(env, cwd, projectConfig)) {
    if (!isRecord(config) || !isRecord(config.provider)) continue;
    for (const [providerId, provider] of Object.entries(config.provider)) {
      if (providerId.includes("/") || !isRecord(provider) || !isRecord(provider.models)) continue;
      for (const [modelId, model] of Object.entries(provider.models)) {
        if (!isRecord(model) || !isRecord(model.cost)) continue;
        const id = `${providerId}/${modelId}`;
        costs.set(id, { ...costs.get(id), ...model.cost });
      }
    }
  }
  return (id) => {
    const cost = costs.get(id);
    const input = price(cost?.input);
    const output = price(cost?.output);
    if (input === undefined || output === undefined) return undefined;
    return input === 0 && output === 0
      ? { basis: "free", source: "owner" }
      : { basis: "metered", usdPerMTok: { input, output }, source: "owner" };
  };
}

/** The providers whose address the person set, in a config OpenCode reads
 * (`api`, or `options.baseURL`) or in the environment: their own endpoint,
 * whatever the provider is called. */
export function openCodeOwnAddresses(env: Record<string, string | undefined>, cwd: string, projectConfig: boolean): (providerId: string) => boolean {
  const own = new Set<string>();
  for (const config of openCodeConfigs(env, cwd, projectConfig)) {
    if (!isRecord(config) || !isRecord(config.provider)) continue;
    for (const [providerId, provider] of Object.entries(config.provider)) {
      if (isRecord(provider) && (typeof provider.api === "string" || (isRecord(provider.options) && typeof provider.options.baseURL === "string"))) own.add(providerId);
    }
  }
  return (providerId) => own.has(providerId) || baseUrlInEnv(env, providerId);
}

/** Forget the parsed file (tests). */
export function resetOpenCodeListedPrices(): void {
  memo = null;
}
