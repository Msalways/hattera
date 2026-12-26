// A model pool as GET /api/routing/pool lists it, made by hand for tests of
// what reads one. Say only what the test is about: an entry is usable unless
// it is removed or not available, and stands in the group its tier label
// names (the first label is easy, the last hard), in the order given.
import { LEVEL_TEXT } from "../routing/levels.ts";
import { perLevel, type PoolEntry, type PoolGroups, type PoolResponse } from "../../shared/routing.ts";

type Listed = "usable" | "whyNot" | "isNew" | "suggestedGroup" | "placedBy" | "olderThan" | "shownAs" | "alsoAs";
export type FixtureEntry = Omit<PoolEntry, Listed> & Partial<Pick<PoolEntry, Listed>>;

export const listed = (entry: FixtureEntry): PoolEntry => {
  const whyNot = entry.whyNot ?? (entry.status === "removed_by_owner" ? "removed" : entry.available ? null : "unavailable");
  return { isNew: false, suggestedGroup: null, placedBy: null, olderThan: null, shownAs: { name: entry.model, exactId: null, from: null, disagrees: false }, alsoAs: [], ...entry, whyNot, usable: whyNot === null };
};

/** Each entry in the group its tier names; none for an entry with no tier. */
export function groupsByTier(entries: readonly FixtureEntry[], tiers: readonly string[]): PoolGroups {
  const at = (from: number, to: number) => entries.filter((entry) => entry.status !== "removed_by_owner" && entry.tier !== null && tiers.indexOf(entry.tier) >= from && tiers.indexOf(entry.tier) <= to)
    .map(({ instanceId, model, variant }) => ({ instanceId, model, variant }));
  return { ...perLevel(() => []), hard: at(2, tiers.length), normal: at(1, 1), easy: at(0, 0) };
}

export function poolOf(entries: readonly FixtureEntry[], more: Partial<Omit<PoolResponse, "entries">> = {}): PoolResponse {
  const tiers = more.tiers ?? ["economy", "standard", "premium"];
  return { version: 1, tiers, entries: entries.map(listed), groups: groupsByTier(entries, tiers), levelText: LEVEL_TEXT, groupsBy: "owner", draft: null, accounts: [], keepUpToDate: true, waiting: [], levelChanges: [], ...more };
}
