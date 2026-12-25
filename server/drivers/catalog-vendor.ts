// A2: a driver tags the models it serves with the upstream provider serving
// them (ModelCatalog option `vendor`), only from what it knows itself: its
// own first-party API on its default address, or a field the engine reports.
// A row that already names its vendor keeps it.
import type { ModelCatalog } from "../contracts.ts";

/** The catalog with every row's vendor set to `vendor` where the row names
 * none; unchanged when the vendor is unknown. */
export function withCatalogVendor<T extends Pick<ModelCatalog, "options">>(catalog: T, vendor: string | undefined): T {
  if (!vendor) return catalog;
  return { ...catalog, options: catalog.options.map((option) => (option.vendor ? option : { ...option, vendor })) };
}

/** The vendor of a first-party API driver: its own provider while it talks
 * to its default address, unknown once the person points it elsewhere (a
 * gateway or a compatible server can serve anything). */
export function firstPartyVendor(url: string | undefined, endpoints: Readonly<Record<string, string>>): string | undefined {
  // No address known (a config that was not decoded) is no known vendor.
  if (typeof url !== "string") return undefined;
  const normalized = url.trim().replace(/\/+$/, "");
  return Object.hasOwn(endpoints, normalized) ? endpoints[normalized] : undefined;
}

/** Whether the environment points the provider at another address, by the
 * name its SDK reads (`<PROVIDER>_BASE_URL`). */
export const baseUrlInEnv = (env: Record<string, string | undefined>, provider: string): boolean =>
  Boolean(env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_BASE_URL`]?.trim());
