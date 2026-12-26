// The pool as the gate for the Chief's model choices (P1-14). Without the
// spine, a model is offered only once some bot or thread already uses it
// (runtime configuredBotModels), which is why an engine nobody picked by hand
// was never used (architecture-plan section 1c). With the spine on, the
// owner's pool decides: every model of it is a choice, but not one the owner
// removed, nor one whose account waits for their yes to spending money.
import { offeredModels, startModel } from "../listed-models.ts";
import type { PoolResponse } from "../../shared/routing.ts";
import { entryOf, whyNotUsable } from "./usable.ts";

const inPool = (pool: PoolResponse, instanceId: string) =>
  new Set(pool.entries.filter((entry) => entry.instanceId === instanceId && entry.variant === "" && whyNotUsable(entry, { cannotRunNow: false }) === null).map((entry) => entry.model));

/** Why a proposed selection may not be used, or null when it is in the pool. */
export function poolProposalRefusal(pool: PoolResponse, selection: { instanceId: string; model: string }): string | null {
  const why = whyNotUsable(entryOf(pool, { instanceId: selection.instanceId, model: selection.model }), { cannotRunNow: false });
  return why === null ? null : `model "${selection.model}" on instance "${selection.instanceId}" cannot be used: ${why}`;
}

/** A ready engine as the team-setup catalog offers it: its in-pool models,
 * the one it starts on when that is one of them. */
export function poolCatalogInstance<T extends { instanceId: string; models: { default: string; options: readonly { id: string; ownChoice?: true; resolvesTo?: string }[] } }>(instance: T, pool: PoolResponse):
  T & { models: T["models"]; modelsChosen: boolean } {
  const models = inPool(pool, instance.instanceId);
  const options = offeredModels(instance.models).filter((option) => models.has(option.id));
  const starts = entryOf(pool, { instanceId: instance.instanceId, model: startModel(instance.models) })?.model;
  const defaultModel = options.find((option) => option.id === starts)?.id ?? options[0]?.id ?? "";
  return { ...instance, models: { ...instance.models, default: defaultModel, options }, modelsChosen: options.length > 0 };
}

/** The catalog's scope line while the pool is the gate. */
export const POOL_CATALOG_SCOPE = "Every ready engine is listed with the models in the owner's model pool; an engine with modelsChosen false has none in the pool. Bot model defaults apply to groups and new threads; existing threads retain their models. Full Access applies requested team setup immediately; other modes return a review card. Existing unauthorized teams remain outside this Chief's scope.";
