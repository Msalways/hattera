// A model pool as GET /api/routing/pool lists it, made by hand for tests of
// what reads one. Say only what the test is about: an entry is usable unless
// it is removed or not available, and stands in the level its `tier`
// names, in the order given.
import { LEVEL_TEXT } from "../routing/levels.ts";
import { isLevel, perLevel, type Level, type PoolEntry, type PoolGroups, type PoolResponse } from "../../shared/routing.ts";

type Listed = "usable" | "whyNot" | "isNew" | "suggestedGroup" | "placedBy" | "olderThan" | "shownAs" | "alsoAs";
/** `tier`: a word for the level the entry stands in here (levelFor). */
export type FixtureEntry = Omit<PoolEntry, Listed> & Partial<Pick<PoolEntry, Listed>> & { tier: string | null };

export const listed = ({ tier: _tier, ...entry }: FixtureEntry): PoolEntry => {
  const whyNot = entry.whyNot ?? (entry.status === "removed_by_owner" ? "removed" : entry.available ? null : "unavailable");
  return { isNew: false, suggestedGroup: null, placedBy: null, olderThan: null, shownAs: { name: entry.model, exactId: null, from: null, disagrees: false }, alsoAs: [], ...entry, whyNot, usable: whyNot === null };
};

/** The level an entry's word stands for here: a level by its own name, or one
 * of the three words the pool had before levels. */
export const levelFor = (tier: string | null): Level | null => (isLevel(tier) ? tier : tier === null ? null : ({ economy: "easy", standard: "normal", premium: "hard" } as Record<string, Level>)[tier] ?? "normal");

/** Each entry in the level its tier names; none for an entry with no tier. */
export const groupsByTier = (entries: readonly FixtureEntry[]): PoolGroups => perLevel((level) => entries
  .filter((entry) => entry.status !== "removed_by_owner" && levelFor(entry.tier) === level).map(({ instanceId, model, variant }) => ({ instanceId, model, variant })));

export function poolOf(entries: readonly FixtureEntry[], more: Partial<Omit<PoolResponse, "entries">> = {}): PoolResponse {
  return { version: 1, entries: entries.map(listed), groups: groupsByTier(entries), levelText: LEVEL_TEXT, groupsBy: "owner", draft: null, accounts: [], keepUpToDate: true, waiting: [], levelChanges: [], ...more };
}
