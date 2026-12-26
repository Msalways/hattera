// Hattera's draft of the levels (rules 15 to 17): a pure function over which
// model each entry is and what the public list says of it. Never the text of
// a name, never a price an engine gave, never a model's opinion.
//
// Account by account, the current models of its makers go into the levels by
// size, for which the maker's list price is the hint. An older version stands
// right behind its newer one in the same level (replaces). Inside a level the
// accounts follow each other in the order they were added: nothing is claimed
// between two makers. What Hattera cannot tell the size of is not placed,
// with the reason.
//
// The list has no sign of its own for a successor, so a model of another size
// that came later at more than half the price is taken for one too: the owner
// sees the older one folded behind it and can split it off.
//
// Modes of one model (a longer context) and the same model served twice are
// one model: they count once for the size and stand side by side.
import { DEFAULT_LEVEL, LEVELS, perLevel, type Level, type ModelIdentity, type PoolDraft, type PoolKey, type UnknownModel } from "../../shared/routing.ts";
import type { MakerModelFacts } from "../model-catalog/makers.ts";
import { sameModel } from "./model-identity.ts";

/** One model of an account, as the draft reads it. */
export interface DraftModel {
  key: PoolKey;
  identity: ModelIdentity;
  /** What the public list says of it; null when it has no such model. */
  facts: MakerModelFacts | null;
  /** The mode it is, "" for none: an older version stands behind the newer
   * one in the same mode. */
  mode?: string;
  /** Not to be placed, whatever is known of it, and why. */
  leftOut?: string;
}

/** The levels of a draft, and which entry stands behind which newer one. */
export interface Draft extends PoolDraft {
  olderThan: Map<string, PoolKey>;
}

export const keyText = (key: PoolKey): string => JSON.stringify([key.instanceId, key.model, key.variant]);

/** B is the newer version of A: another model of the same line, released
 * later, whose list price is more than half of A's. A much cheaper one of the
 * line is a smaller model, not a successor. Whatever the list does not say
 * replaces nothing. Both are of one account. */
export function replaces(newer: Pick<DraftModel, "identity" | "facts">, older: Pick<DraftModel, "identity" | "facts">): boolean {
  const [b, a] = [newer.facts, older.facts];
  if (!a || !b || a.family === null || a.family !== b.family || a.released === null || b.released === null || a.price === null || b.price === null) return false;
  return b.released > a.released && b.price > a.price / 2 && sameModel(newer.identity, older.identity) === "no";
}

/** The level of each of `count` models, the largest first: the middle one is
 * ordinary work, and the ends are used only when there are enough sizes. */
export function levelsBySize(count: number): Level[] {
  const middle = LEVELS.indexOf(DEFAULT_LEVEL);
  if (count <= 1) return LEVELS.slice(middle, middle + count);
  if (count === 2) return LEVELS.slice(middle - 1, middle + 1);
  if (count === 3) return LEVELS.slice(middle - 1, middle + 2);
  if (count === 4) return LEVELS.slice(0, 4);
  const above = LEVELS.slice(0, middle);
  const below = LEVELS.slice(middle + 1);
  return [...above, ...Array<Level>(count - above.length - below.length).fill(DEFAULT_LEVEL), ...below];
}

const WHY_UNKNOWN: Record<UnknownModel["why"], string> = {
  alias: "Its name moves to whatever is newest, and its program does not say which model that is now.",
  "maker-unknown": "Hattera cannot tell which maker's model it is.",
  "not-listed": "The public list of models does not have it yet.",
  "not-reported": "Its program does not say which model it is.",
  "not-recorded": "Its program has not said yet which model it is.",
};

/** Why nothing can be worked out for a model; null when it can be placed. */
export function whyNotPlaced({ identity, facts, leftOut }: DraftModel): string | null {
  if (leftOut) return leftOut;
  if (!identity.known) return WHY_UNKNOWN[identity.why];
  if (!facts) return WHY_UNKNOWN["not-listed"];
  return facts.price === null ? "The public list has no price for it, so Hattera cannot tell its size." : null;
}

type Placeable = DraftModel & { facts: MakerModelFacts & { price: number } };

/** Larger first, then newer; the order given for the rest. */
const bySize = (a: Placeable, b: Placeable) => b.facts.price - a.facts.price || newestFirst(a, b);
const newestFirst = (a: Placeable, b: Placeable) => (b.facts.released ?? "").localeCompare(a.facts.released ?? "");

const modelOf = ({ identity }: DraftModel) => (identity.known ? `${identity.maker}/${identity.id}` : "");

/** One account's models in the levels, each level in the order to try. */
function draftAccount(models: readonly Placeable[], olderThan: Draft["olderThan"]): Record<Level, Placeable[]> {
  const byModel = new Map<string, Placeable[]>();
  for (const model of models) byModel.set(modelOf(model), [...(byModel.get(modelOf(model)) ?? []), model]);
  const each = [...byModel.values()].map((entries) => entries[0]!);
  /** The newest model that replaces this one. */
  const newerOf = (model: Placeable) => each.filter((other) => replaces(other, model)).sort(newestFirst)[0];
  const headOf = (model: Placeable): Placeable => {
    const newer = newerOf(model);
    return newer ? headOf(newer) : model;
  };
  const current = each.filter((model) => !newerOf(model)).sort(bySize);
  const older = new Map(current.map((head) => [head, [] as Placeable[]]));
  for (const model of each) if (newerOf(model)) older.get(headOf(model))!.push(model);

  /** A current model with what stands behind it, once for each of its modes. */
  const stacks = (head: Placeable): Placeable[] => {
    const heads = byModel.get(modelOf(head))!;
    const behind = new Map(heads.map((entry) => [entry, [entry]]));
    for (const model of [...older.get(head)!].sort(newestFirst)) {
      for (const entry of byModel.get(modelOf(model))!) behind.get(heads.find((found) => (found.mode ?? "") === (entry.mode ?? "")) ?? heads[0]!)!.push(entry);
    }
    return [...behind.values()].flatMap((stack) => {
      stack.forEach((entry, at) => {
        if (at > 0) olderThan.set(keyText(entry.key), stack.slice(0, at).findLast((before) => replaces(before, entry))?.key ?? stack[0]!.key);
      });
      return stack;
    });
  };
  const sizes = levelsBySize(current.length);
  return perLevel((level) => {
    const here = current.filter((_, index) => sizes[index] === level);
    // Of one line in one level, the newer comes first; the lines by size.
    const line = (model: Placeable) => model.facts.family ?? modelOf(model);
    return [...new Set(here.map(line))].flatMap((name) => here.filter((model) => line(model) === name).sort(newestFirst)).flatMap(stacks);
  });
}

/** The draft over every account's models, the accounts in the order they
 * were added. */
export function draftOf(accounts: readonly (readonly DraftModel[])[]): Draft {
  const olderThan: Draft["olderThan"] = new Map();
  const notPlaced: Draft["notPlaced"] = [];
  const drafts = accounts.map((models) => {
    const placeable: Placeable[] = [];
    for (const model of models) {
      const why = whyNotPlaced(model);
      if (why !== null) notPlaced.push({ key: model.key, why });
      // SAFETY: whyNotPlaced gave no reason, so there are facts with a price.
      else placeable.push(model as Placeable);
    }
    return draftAccount(placeable, olderThan);
  });
  return { groups: perLevel((level) => drafts.flatMap((draft) => draft[level].map((model) => model.key))), notPlaced, olderThan };
}
