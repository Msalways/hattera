// The owner's setup of models, as the screens read it: one group per level
// of difficulty, each an ordered list of models from any providers, any of
// them empty (GET /api/routing/pool `groups` and `draft`). An older version
// stands right behind its newer one in the same level (`olderThan`) and moves
// with it, so places count such a stack as one. The server chooses who works;
// this only moves models between and within levels, fits groups to a list that
// changed underneath, and says which level takes work another cannot.
import { DEFAULT_LEVEL, LEVELS, type Level, type PoolEntry, type PoolGroups, type PoolKey, type PoolResponse } from "../../shared/routing";

/** One selection as a stable string, for keys and select values. */
export function selectionKey(selection: { instanceId: string; model: string; variant?: string }): string {
  return `${selection.instanceId}/${selection.model}/${selection.variant ?? ""}`;
}

/** A place in a level; 0 takes work first. */
export interface GroupPlace {
  group: Level;
  at: number;
}
/** A model with the older versions behind it, the newest first. */
export type Stack = readonly [PoolKey, ...PoolKey[]];
export type Stacks = Record<Level, Stack[]>;

const plain = ({ instanceId, model, variant }: PoolKey): PoolKey => ({ instanceId, model, variant });
const same = (a: PoolKey, b: PoolKey) => selectionKey(a) === selectionKey(b);
// SAFETY: LEVELS names every key of the record.
const each = <T>(change: (level: Level) => T) => Object.fromEntries(LEVELS.map((level) => [level, change(level)])) as Record<Level, T>;

/** The groups a screen starts from: the owner's, or Hattera's draft. */
export const groupsToShow = (pool: Pick<PoolResponse, "groups" | "draft">): PoolGroups => pool.draft?.groups ?? pool.groups;

/** `wanted` without the models the pool no longer has, or that were removed. */
export function fitGroups(wanted: PoolGroups, pool: Pick<PoolResponse, "entries">): PoolGroups {
  const there = new Set(pool.entries.filter((entry) => entry.whyNot !== "removed").map(selectionKey));
  return each((level) => wanted[level].filter((key) => there.has(selectionKey(key))).map(plain));
}

/** The levels as stacks: a model right behind its newer version belongs to
 * it; anywhere else it is a row of its own. */
export function stacksOf(groups: PoolGroups, entries: readonly Pick<PoolEntry, "instanceId" | "model" | "variant" | "olderThan">[]): Stacks {
  const newer = new Map(entries.flatMap((entry) => (entry.olderThan ? [[selectionKey(entry), entry.olderThan] as const] : [])));
  return each((level) => groups[level].reduce<Stack[]>((stacks, key) => {
    const behind = newer.get(selectionKey(key));
    const last = stacks.at(-1);
    return behind && last?.some((item) => same(item, behind)) ? [...stacks.slice(0, -1), [...last, plain(key)] as const] : [...stacks, [plain(key)] as const];
  }, []));
}
export const groupsOf = (stacks: Stacks): PoolGroups => each((level) => stacks[level].flat());

/** Where a model stands as a row of its own; null when it is behind another
 * or in no level. */
export function placeOf(stacks: Stacks, model: PoolKey): GroupPlace | null {
  for (const group of LEVELS) {
    const at = stacks[group].findIndex(([head]) => same(head, model));
    if (at >= 0) return { group, at };
  }
  return null;
}

/** Where to put a model back after a move: its own place, or right behind the
 * newer one it stood behind. */
export function placeToReturn(stacks: Stacks, model: PoolKey): GroupPlace | null {
  for (const group of LEVELS) {
    const at = stacks[group].findIndex((stack) => stack.some((key) => same(key, model)));
    if (at >= 0) return { group, at: same(stacks[group][at]![0], model) ? at : at + 1 };
  }
  return null;
}

/** The levels with `model` at `to`, or in none when `to` is null. What stands
 * behind it goes along to a new place, and takes its place when it leaves the
 * levels. A model that stood behind another becomes a row of its own. */
export function putModel(stacks: Stacks, model: PoolKey, to: GroupPlace | null): Stacks {
  const own = LEVELS.flatMap((level) => stacks[level]).find(([head]) => same(head, model));
  const moved: Stack = to && own ? own : [plain(model)];
  return each((level) => {
    const rest = stacks[level].flatMap((stack) => {
      const left = stack.filter((key) => !moved.some((item) => same(item, key)));
      const [head, ...behind] = left;
      return head ? [[head, ...behind] as const] : [];
    });
    if (to?.group !== level) return rest;
    const at = Math.max(0, Math.min(to.at, rest.length));
    return [...rest.slice(0, at), moved, ...rest.slice(at)];
  });
}

/** One step for the keyboard: within a level, and over its edge into the next
 * one (at the end of the harder one, or the top of the easier). Null at the
 * very top and bottom. */
export function stepFrom(stacks: Stacks, { group, at }: GroupPlace, by: -1 | 1): GroupPlace | null {
  const next = at + by;
  if (next >= 0 && next < stacks[group].length) return { group, at: next };
  const beside = LEVELS[LEVELS.indexOf(group) + by];
  return beside ? { group: beside, at: by < 0 ? stacks[beside].length : 0 } : null;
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
 * placed ones first, in their order, then the rest. Not the removed ones,
 * nor those that wait for a yes to spend money. One that cannot run right now
 * is still theirs to pick. */
export function modelsToPick(pool: PoolResponse): PoolEntry[] {
  const open = new Map(pool.entries.filter((entry) => entry.whyNot !== "removed" && entry.whyNot !== "needs-yes").map((entry) => [selectionKey(entry), entry]));
  const placed = LEVELS.flatMap((group) => groupsToShow(pool)[group]).map(selectionKey);
  return [...new Set([...placed, ...open.keys()])].flatMap((key) => open.get(key) ?? []);
}
