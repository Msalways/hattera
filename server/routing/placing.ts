// How entries stand in the levels, and how Hattera puts a new model among
// them (rules 15a and 19): pure functions over one arrangement.
//
// A new model whose older version Hattera placed takes that one's position,
// with the older one right behind it. One whose newer version already stands
// in the levels goes behind that one. Any other goes last in the level the
// draft gives it, so what was there is not pushed aside. What the owner
// placed is never moved.
import { LEVELS, perLevel, type Level, type PlacedBy, type PoolKey } from "../../shared/routing.ts";

export interface Placed {
  key: PoolKey;
  by: PlacedBy;
  /** The newer version it stands behind. */
  olderThan: PoolKey | null;
}
export type Arrangement = Record<Level, Placed[]>;

/** Where an entry stood. */
export interface Stood {
  key: PoolKey;
  level: Level;
  at: number;
}

export interface Lines {
  replaces(newer: PoolKey, older: PoolKey): boolean;
  /** Its release date, "" when nobody says. */
  released(key: PoolKey): string;
}

export const sameEntry = (a: PoolKey, b: PoolKey): boolean => a.instanceId === b.instanceId && a.model === b.model && a.variant === b.variant;

export function standsAt(levels: Arrangement, key: PoolKey): Stood | null {
  for (const level of LEVELS) {
    const at = levels[level].findIndex((item) => sameEntry(item.key, key));
    if (at >= 0) return { key, level, at };
  }
  return null;
}

/** Each entry behind the newer version it says it is behind, or, where that
 * one is gone from before it, behind another newer version there (never one
 * the owner placed); else a row of its own. */
export function settled(levels: Arrangement, lines: Pick<Lines, "replaces">): Arrangement {
  return perLevel((level) => {
    let stack: PoolKey[] = [];
    return levels[level].map((item): Placed => {
      const { olderThan } = item;
      const behind = olderThan === null ? null
        : stack.find((key) => sameEntry(key, olderThan)) ?? (item.by === "hattera" ? stack.findLast((key) => lines.replaces(key, item.key)) ?? null : null);
      stack = behind ? [...stack, item.key] : [item.key];
      return { ...item, olderThan: behind };
    });
  });
}

/** An entry with what stands behind it, from its place on. */
function blockAt(levels: Arrangement, { level, at }: Stood): Placed[] {
  const block = [levels[level][at]!];
  for (const item of levels[level].slice(at + 1)) {
    if (!item.olderThan || !block.some(({ key }) => sameEntry(key, item.olderThan!))) break;
    block.push(item);
  }
  return block;
}

export interface Joined {
  levels: Arrangement;
  level: Level;
  /** The older version whose position it took. */
  replaced: PoolKey | null;
  /** The older versions that came to stand behind it from another place. */
  moved: Stood[];
}

/** The levels with `key` placed by Hattera; null when nothing says where.
 * `drafted`: the level the draft gives it. */
export function join(levels: Arrangement, key: PoolKey, lines: Lines, drafted: Level | null): Joined | null {
  const placed = LEVELS.flatMap((level) => levels[level]).filter((item) => item.key.instanceId === key.instanceId);
  const newestFirst = (a: Placed, b: Placed) => lines.released(b.key).localeCompare(lines.released(a.key));
  const newer = placed.filter((item) => lines.replaces(item.key, key)).sort(newestFirst)[0];
  const older = placed.filter((item) => item.by === "hattera" && lines.replaces(key, item.key)).sort(newestFirst);

  const blocks: Placed[][] = [];
  const taken = (item: Placed) => blocks.some((block) => block.some((other) => sameEntry(other.key, item.key)));
  for (const item of older) {
    if (!taken(item)) blocks.push([{ ...item, olderThan: key }, ...blockAt(levels, standsAt(levels, item.key)!).slice(1).filter((other) => !taken(other))]);
  }
  const rest = (level: Level) => levels[level].filter((item) => !taken(item));

  let level: Level;
  let at: number;
  let olderThan: PoolKey | null = null;
  if (newer) {
    const stood = standsAt(levels, newer.key)!;
    level = stood.level;
    // After the versions behind it that are newer still.
    const between = blockAt(levels, stood).filter((item) => !taken(item) && (sameEntry(item.key, newer.key) || lines.released(item.key) > lines.released(key)));
    olderThan = between.findLast((item) => lines.replaces(item.key, key))?.key ?? newer.key;
    at = rest(level).findIndex((item) => sameEntry(item.key, between.at(-1)!.key)) + 1;
  } else if (older[0]) {
    const stood = standsAt(levels, older[0].key)!;
    level = stood.level;
    at = levels[level].slice(0, stood.at).filter((item) => !taken(item)).length;
  } else if (drafted) {
    level = drafted;
    at = levels[level].length;
  } else return null;

  const next: Arrangement = perLevel(rest);
  next[level].splice(at, 0, { key, by: "hattera", olderThan }, ...blocks.flat());
  const moved = blocks.flat().flatMap((item) => {
    const stood = standsAt(levels, item.key)!;
    return stood.level === level ? [] : [stood];
  });
  return { levels: settled(next, lines), level, replaced: newer ? null : older[0]?.key ?? null, moved };
}

/** The levels without `key`. What stood behind it keeps the position. */
export const without = (levels: Arrangement, key: PoolKey): Arrangement => perLevel((level) => levels[level].filter((item) => !sameEntry(item.key, key)));

/** The levels with an entry back where it stood, as near as they still go. */
export function putBack(levels: Arrangement, stood: Stood, item: Placed): Arrangement {
  const next = without(levels, stood.key);
  next[stood.level].splice(Math.min(stood.at, next[stood.level].length), 0, item);
  return next;
}
