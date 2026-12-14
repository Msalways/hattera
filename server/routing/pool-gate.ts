// The pool as the gate for the Chief's model choices (P1-14). Without the
// spine, a model is offered only once some bot or thread already uses it
// (runtime configuredBotModels), which is why an engine nobody picked by hand
// was never used (architecture-plan section 1c). With the spine on, the
// owner's pool decides: every in-pool model is a choice, and one the owner
// removed is not.
import type { PoolResponse } from "../../shared/routing.ts";

const inPool = (pool: PoolResponse, instanceId: string) =>
  new Set(pool.entries.filter((entry) => entry.instanceId === instanceId && entry.variant === "" && entry.status === "in_pool").map((entry) => entry.model));

/** Why a proposed selection may not be used, or null when it is in the pool. */
export function poolProposalRefusal(pool: PoolResponse, selection: { instanceId: string; model: string }): string | null {
  const entry = pool.entries.find((candidate) => candidate.instanceId === selection.instanceId && candidate.model === selection.model && candidate.variant === "");
  if (!entry) return `model "${selection.model}" on instance "${selection.instanceId}" is not in the model pool`;
  if (entry.status === "offered") return `model "${selection.model}" on instance "${selection.instanceId}" is not in the model pool: the owner has not admitted it yet`;
  if (entry.status !== "in_pool") return `model "${selection.model}" on instance "${selection.instanceId}" was removed from the model pool by the owner`;
  return null;
}

/** A ready engine as the team-setup catalog offers it: its in-pool models,
 * the engine's default when that is one of them. */
export function poolCatalogInstance<T extends { instanceId: string; models: { default: string; options: readonly { id: string }[] } }>(instance: T, pool: PoolResponse):
  T & { models: T["models"]; modelsChosen: boolean } {
  const models = inPool(pool, instance.instanceId);
  const options = instance.models.options.filter((option) => models.has(option.id));
  const defaultModel = options.some((option) => option.id === instance.models.default) ? instance.models.default : options[0]?.id ?? "";
  return { ...instance, models: { ...instance.models, default: defaultModel, options }, modelsChosen: options.length > 0 };
}

/** The catalog's scope line while the pool is the gate. */
export const POOL_CATALOG_SCOPE = "Every ready engine is listed with the models in the owner's model pool; an engine with modelsChosen false has none in the pool. Bot model defaults apply to groups and new threads; existing threads retain their models. Full Access applies requested team setup immediately; other modes return a review card. Existing unauthorized teams remain outside this Chief's scope.";
