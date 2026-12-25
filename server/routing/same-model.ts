// Whether two models that ran, or are about to, are one model. Every decision
// about an independent reviewer asks this one function (independence.ts).
//
// INTERIM body. Hattera has no single identity for a model yet. When
// `sameModel(a, b)` lands, it replaces the body below and nothing else moves.
// Until then ids are never normalised or guessed at, and who serves a model
// says nothing about which it is: a reseller lists another maker's model under
// its own spelling. So "different" is only what one engine says itself: it
// reported both ids, they are not equal, and its listing shows that neither is
// an alias. Everything else, two vendors included, is not known.

/** One side: an id on one engine instance. */
export interface ModelSide {
  instanceId: string;
  id: string;
  /** The engine said it runs this id: it reported it for the run, or, before
   * a run, for the last run of the name or in its listing. */
  reported: boolean;
  /** Whether the engine's listing resolves the id to another one; null when
   * it does not tell. */
  alias: boolean | null;
}

export type ModelComparison = "same" | "different" | "unknown";

export function compareTwoModels(a: ModelSide, b: ModelSide): ModelComparison {
  if (a.instanceId !== b.instanceId) return "unknown";
  if (a.id === b.id) return "same";
  return a.reported && b.reported && a.alias === false && b.alias === false ? "different" : "unknown";
}
