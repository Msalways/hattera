// The owner's setup of models, as the screens read it: one group per level
// of difficulty, each an ordered list of models from any providers, any of
// them empty (GET /api/routing/pool `groups` and `draft`). The server chooses
// who works; this only moves models between and within groups, fits groups to a list
// that changed underneath, and says which group takes work another cannot.
import { DEFAULT_LEVEL, LEVELS, type Level, type PoolEntry, type PoolGroups, type PoolKey, type PoolResponse } from "../../shared/routing";

/** One selection as a stable string, for keys and select values. */
export function selectionKey(selection: { instanceId: string; model: string; variant?: string }): string {
  return `${selection.instanceId}/${selection.model}/${selection.variant ?? ""}`;
}

/** A place in a group; 0 takes work first. */
export interface GroupPlace {
  group: Level;
  at: number;
}

const plain = ({ instanceId, model, variant }: PoolKey): PoolKey => ({ instanceId, model, variant });
const same = (a: PoolKey, b: PoolKey) => selectionKey(a) === selectionKey(b);
// SAFETY: LEVELS names every key of PoolGroups.
const each = (change: (group: Level) => PoolKey[]) => Object.fromEntries(LEVELS.map((level) => [level, change(level)])) as PoolGroups;

/** The groups a screen starts from: the owner's, or Hattera's draft. */
export const groupsToShow = (pool: Pick<PoolResponse, "groups" | "draft">): PoolGroups => pool.draft?.groups ?? pool.groups;

/** `wanted` without the models the pool no longer has, or that were removed. */
export function fitGroups(wanted: PoolGroups, pool: Pick<PoolResponse, "entries">): PoolGroups {
  const there = new Set(pool.entries.filter((entry) => entry.whyNot !== "removed").map(selectionKey));
  return each((group) => wanted[group].filter((key) => there.has(selectionKey(key))).map(plain));
}

export function placeOf(groups: PoolGroups, model: PoolKey): GroupPlace | null {
  for (const group of LEVELS) {
    const at = groups[group].findIndex((key) => same(key, model));
    if (at >= 0) return { group, at };
  }
  return null;
}

/** The groups with `model` at `to`, or in none when `to` is null. It leaves
 * the place it had, the others stay as they stood. */
export function putModel(groups: PoolGroups, model: PoolKey, to: GroupPlace | null): PoolGroups {
  return each((group) => {
    const rest = groups[group].filter((key) => !same(key, model)).map(plain);
    if (to?.group !== group) return rest;
    const at = Math.max(0, Math.min(to.at, rest.length));
    return [...rest.slice(0, at), plain(model), ...rest.slice(at)];
  });
}

/** One step for the keyboard: within a group, and over its edge into the
 * next one (at the end of the harder group, or the top of the easier). Null
 * at the very top and bottom. */
export function stepFrom(groups: PoolGroups, { group, at }: GroupPlace, by: -1 | 1): GroupPlace | null {
  const next = at + by;
  if (next >= 0 && next < groups[group].length) return { group, at: next };
  const beside = LEVELS[LEVELS.indexOf(group) + by];
  return beside ? { group: beside, at: by < 0 ? groups[beside].length : 0 } : null;
}

/** The level an empty one goes to: the next harder one that is not empty,
 * else the next easier. Null when all are empty. */
export function goesTo(groups: PoolGroups, group: Level): Level | null {
  if (groups[group].length) return group;
  const at = LEVELS.indexOf(group);
  return [...LEVELS.slice(0, at).reverse(), ...LEVELS.slice(at + 1)].find((other) => groups[other].length) ?? null;
}

/** The model that is first in line now for work of one level: in its group,
 * else in the nearest harder one where something can run, else the nearest
 * easier. Null when nothing in the groups can. */
export function firstInLine(groups: PoolGroups, level: Level, usable: (key: PoolKey) => boolean): PoolKey | null {
  const at = LEVELS.indexOf(goesTo(groups, level) ?? DEFAULT_LEVEL);
  const line = [...LEVELS.slice(0, at + 1).reverse(), ...LEVELS.slice(at + 1)];
  return line.flatMap((group) => groups[group].find(usable) ?? [])[0] ?? null;
}

/** The models a person may pick for a bot, a conversation or the lead: the
 * grouped ones first, in their order, then the rest. Not the removed ones,
 * nor those that wait for a yes to spend money. One that cannot run right now
 * is still theirs to pick. */
export function modelsToPick(pool: PoolResponse): PoolEntry[] {
  const open = new Map(pool.entries.filter((entry) => entry.whyNot !== "removed" && entry.whyNot !== "needs-yes").map((entry) => [selectionKey(entry), entry]));
  const placed = LEVELS.flatMap((group) => groupsToShow(pool)[group]).map(selectionKey);
  return [...new Set([...placed, ...open.keys()])].flatMap((key) => open.get(key) ?? []);
}
