// How an account is paid for, and whether a model on it may run without the
// owner's yes to spending money there.
//
// What counts, in this order:
// - the owner's: a price of nothing they gave a model of their own provider;
// - the driver's own word (ProviderSnapshot.billing);
// - without one, the prices the engine's catalog gives its models, when every
//   model has one with a known source: all of them free, all of them covered
//   by a plan, or any of them charged per token.
// Anything else is `unknown`, and waits for the owner like an account that
// charges per use. A plan covers the models its engine offers with it: one
// the person added to the engine themselves (`custom`) may be served, and
// charged, by somebody else, so it is not covered.
import type { SelectableInstance } from "../default-model-selection.ts";
import { modelPriceOf, type AccountBilling } from "../../shared/routing.ts";

type Engine = Pick<SelectableInstance, "snapshot" | "models">;

type Option = Engine["models"]["options"][number];
const ownersFree = (option: Option) => option.price?.basis === "free" && option.price.source === "owner";
const priceOf = (option: Option, now: number) => {
  const price = modelPriceOf(option.price, now);
  return price.source === "unknown" ? "unknown" : price.basis;
};

export function accountBilling(engine: Engine, now: number = Date.now()): AccountBilling {
  if (engine.models.options.length > 0 && engine.models.options.every(ownersFree)) return "free";
  if (engine.snapshot.billing === "metered") return "per-use";
  if (engine.snapshot.billing === "subscription") return "subscription";
  const bases = new Set(engine.models.options.map((option) => priceOf(option, now)));
  if (bases.has("metered")) return "per-use";
  if (bases.size === 0 || bases.has("unknown")) return "unknown";
  return bases.has("subscription") ? "subscription" : "free";
}

/** Whether the account's own billing lets this model run with no yes. */
export function paidForAlready(engine: Engine, model: string, billing: AccountBilling, now: number = Date.now()): boolean {
  if (billing === "free") return true;
  const option = engine.models.options.find((candidate) => candidate.id === model);
  if (option && ownersFree(option)) return true;
  if (billing !== "subscription") return false;
  // One its engine does not list now (its listing did not come, or it moved
  // on) runs on the same login as the others.
  return !option?.custom || priceOf(option, now) === "free";
}
