// Which engines a lead's review runs on (SV-12), in order.
//
// Every engine family implements the isolated, tool-free review call
// (reviewPermission, drivers/review-call.ts), so a lead on any engine can
// review. The lead's own engine goes first when it can run now. When it
// cannot (signed out, not installed, turned off, refused by the
// organisation, or without the call at all), and as a hand-over when its call
// fails before answering, the review runs on another connected engine that
// can, still as the lead (its name, role and instructions are in the prompt):
//
// - Routing spine on (features.routingSpine): the owner's model pool decides.
//   Each engine is placed by the pool tier of the model it reviews on
//   (reviewModel), cheapest tier first; an engine whose review model is not
//   in the pool yet comes after those that are, and one the owner removed
//   from the pool is never used.
// - Otherwise: engines whose review model has a known price, cheapest first,
//   then the rest. A review is a short JSON answer, so a cheap, fast model is
//   the right one; price is the one data-backed sign of it.
// - Ties keep the configured engine order. Nothing is ranked by a name.
//
// Only an engine that can run a turn now is used (readyToRun: enabled,
// available, allowed by the organisation, signed in), and with the spine on
// only on an account the owner lets spend money, where it can. With none anywhere the
// list is empty and the request goes to the owner, as before lead review.
import { readyToRun, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { reviewModel, reviewModelCost } from "../drivers/review-call.ts";
import type { LeadReviewer } from "./index.ts";

/** Most engines one review tries: the lead's own and two fallbacks. */
export const MAX_REVIEW_ENGINES = 3;

export interface ReviewCapableEngine extends SelectableInstance {
  /** How the decision log names the engine. */
  name: string;
  /** The engine's review call, when it has one. */
  review?: (prompt: string, signal: AbortSignal) => Promise<string>;
}

type Ready = ReviewCapableEngine & { review: NonNullable<ReviewCapableEngine["review"]> };

/** The engines to review on for a lead whose own engine is `leadInstanceId`. */
export function chooseReviewers(
  leadInstanceId: string,
  engines: readonly ReviewCapableEngine[],
  context: Pick<DefaultSelectionContext, "refusal" | "pool"> = {},
  max = MAX_REVIEW_ENGINES,
): LeadReviewer[] {
  const usable = (engine: ReviewCapableEngine): engine is Ready => Boolean(engine.review) && readyToRun(engine, context)
    && !context.pool?.waitsForYes(engine, reviewModel(engine.models));
  const own = engines.find((engine) => engine.instanceId === leadInstanceId);
  const ordered: LeadReviewer[] = own && usable(own)
    ? [{ engine: { instanceId: own.instanceId, name: own.name, fallback: false }, review: own.review }]
    : [];
  const others = engines.filter((engine): engine is Ready => engine.instanceId !== leadInstanceId && usable(engine));
  for (const engine of fallbackOrder(others, context.pool ?? null)) {
    if (ordered.length >= max) break;
    ordered.push({ engine: { instanceId: engine.instanceId, name: engine.name, fallback: true }, review: engine.review });
  }
  return ordered;
}

function fallbackOrder(engines: readonly Ready[], pool: DefaultSelectionContext["pool"] | null): Ready[] {
  const ranked = engines.map((engine, index) => {
    if (!pool) {
      const cost = reviewModelCost(engine.models);
      return { engine, index, rank: cost ?? Number.POSITIVE_INFINITY, removed: false };
    }
    const tiers = pool.tiers();
    const entry = pool.get({ instanceId: engine.instanceId, model: reviewModel(engine.models), variant: "" });
    // An offered model the owner has not admitted is not in the pool yet.
    const position = entry?.status === "in_pool" && entry.tier !== null ? tiers.indexOf(entry.tier) : -1;
    return { engine, index, rank: position < 0 ? tiers.length : position, removed: entry?.status === "removed_by_owner" };
  });
  return ranked.filter((entry) => !entry.removed)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.engine);
}
