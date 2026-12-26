// Why a pool entry may not be used, in words: the one text for every place
// that is given a model by name instead of asking the router (a lead's pick,
// a proposal, the owner's choice for a conversation, the lead's own model, a
// hand-off in a room).
import type { MoneyQuestion, PoolEntry, PoolResponse } from "../../shared/routing.ts";

/** Said to a bot or a person when only the owner's yes is missing. */
export const NEEDS_YES = "its account can cost money for each use, and the owner has not said yes to that account yet (Settings, AI, Model routing)";

/** The account whose yes is all that is missing, for the answer to a choice
 * (shared/routing.ts MoneyQuestion). */
export const moneyQuestion = (entry: PoolEntry | undefined): MoneyQuestion["needsYes"] | undefined =>
  (entry?.whyNot === "needs-yes" ? { instanceId: entry.instanceId } : undefined);

/** Null when the entry may be used. `cannotRunNow: false` leaves out what
 * ends on its own: a model may be chosen while its engine is not ready.
 * `forLead`: the lead reads it, so it names no engine or model. */
export function whyNotUsable(entry: PoolEntry | undefined, options: { cannotRunNow?: boolean; forLead?: boolean } = {}): string | null {
  if (!entry) return "it is not in the model pool";
  if (entry.whyNot === "removed") return "the owner removed it from the model pool";
  if (entry.whyNot === "needs-yes") return NEEDS_YES;
  return entry.whyNot === "unavailable" && options.cannotRunNow !== false ? (options.forLead ? "it cannot run now" : `it cannot run now: ${entry.unavailableReason ?? "its engine is not ready"}`) : null;
}

/** The entry a choice names, by its own id or by a short name of the same
 * model: a choice stored under one keeps working. */
export const entryOf = (pool: Pick<PoolResponse, "entries">, key: { instanceId: string; model: string; variant?: string }): PoolEntry | undefined => {
  const own = pool.entries.filter((entry) => entry.instanceId === key.instanceId && entry.variant === (key.variant ?? ""));
  return own.find((entry) => entry.model === key.model) ?? own.find((entry) => entry.alsoAs.includes(key.model));
};
