// The one copy of models.dev's catalog this server process reads: the OpenCode
// driver's prices and provider key names, the router's per-model facts, and
// Settings' price list all go through it, so a refresh is seen by every
// reader at once and there is never a second copy that lags behind.
//
// It fetches only while the server's refresh policy allows (refresher.ts
// modelCatalogRefreshPolicy). Until the server sets that policy, nothing is
// fetched: a reader created before boot decides what kind of install this
// is can only read.
import { DATA_DIR } from "../config.ts";
import { ModelCatalogStore } from "./catalog.ts";

let fetchAllowed: () => boolean = () => false;
let store: ModelCatalogStore | null = null;

export function processModelCatalog(): ModelCatalogStore {
  store ??= new ModelCatalogStore({ dataDir: DATA_DIR, fetchDisabled: () => !fetchAllowed() });
  return store;
}

/** The server sets this once it knows what kind of install it is. Asked
 * before every fetch, so a policy that changes while it runs (an
 * organisation enrolling this desktop) takes effect at once. */
export function setProcessModelCatalogFetchPolicy(allowed: () => boolean): void {
  fetchAllowed = allowed;
}
