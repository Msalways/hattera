// Model prices as OpenCode itself lists them: from the models catalog file
// OpenCode keeps on disk (models.dev's api.json), read only.
//
// OpenCode 2's ACP model list carries names and ids but no prices, so this
// file is where OpenCode's own price for a model lives. OpenCode reads it
// from OPENCODE_MODELS_PATH when that is set, else from
// `<xdg cache>/opencode/models.json` (openCodeCatalogCachePath), in the
// environment it runs with. It refreshes the file from models.dev when it
// starts (unless OPENCODE_DISABLE_MODELS_FETCH) and periodically while it
// runs, and Hattera starts it on every catalog refresh; the file's
// modification time is when a refresh last succeeded, and each price carries it as `asOf`, so a free price on
// old data expires (FREE_PRICE_MAX_AGE_MS).
//
// Mapping, as OpenCode resolves a `providerID/modelID` reference: the
// provider is the text before the first `/` and the model is all the rest
// (an OpenRouter model id has slashes of its own). The price is
// `catalog[providerID].models[modelID].cost`, looked up by exact key:
// input and output both 0 is free, any other pair of non-negative numbers
// is metered at that many US dollars per million tokens.
//
// Nothing is guessed. A model the file does not list, a file that is
// missing, unreadable, too large or not shaped as models.dev's catalog, and
// a model whose cost is absent or malformed all give no price (unknown).
// The model's id text is never read for a price.
import { readFileSync, statSync } from "node:fs";

import type { ModelPrice } from "../../../shared/routing.ts";
import { CATALOG_MAX_BYTES, openCodeCatalogCachePath } from "../../model-catalog/catalog.ts";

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

/** OpenCode's listed prices for an OpenCode process run with `env`, as
 * its catalog file says them now (source `provider-listed`, dated by the
 * file's modification time). Reads the file again whenever it changed. */
export function openCodeListedPrices(env: Record<string, string | undefined>): OpenCodeListedPrice {
  const path = openCodeModelsPath(env);
  let asOf: number;
  let costs: Map<string, { input: number; output: number }>;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > CATALOG_MAX_BYTES) return () => undefined;
    asOf = Math.floor(stat.mtimeMs);
    const key = `${path}\u0000${stat.mtimeMs}\u0000${stat.size}`;
    if (memo?.key !== key) memo = { key, costs: costsIn(readFileSync(path, "utf8")) };
    costs = memo.costs;
  } catch {
    return () => undefined;
  }
  return (id) => {
    const cost = costs.get(id);
    if (!cost) return undefined;
    return cost.input === 0 && cost.output === 0
      ? { basis: "free", source: "provider-listed", asOf }
      : { basis: "metered", usdPerMTok: { input: cost.input, output: cost.output }, source: "provider-listed", asOf };
  };
}

/** Forget the parsed file (tests). */
export function resetOpenCodeListedPrices(): void {
  memo = null;
}
