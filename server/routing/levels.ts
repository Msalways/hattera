// What each level of work is for, as the lead model reads it (lead-routing.ts)
// until the owner writes their own words (PoolPatch.levelText). By what can
// go wrong, as it can be seen in the task, never by its size or a feeling
// about it, and with no model, engine or vendor named.
import { DEFAULT_LEVEL, isLevel, LEVELS, type Level, type PoolKey, type PoolResponse } from "../../shared/routing.ts";

export const LEVEL_TEXT: Record<Level, string> = {
  extra_hard: "a design others build on, a mistake that is costly or hard to undo, or hard work that already failed a check twice",
  hard: "several parts depend on each other, or the cause is not known",
  normal: "something to decide, or a mistake can go unseen; when unsure",
  easy: "nothing to decide, a known pattern, mistakes show at once",
  very_easy: "one obvious change, a look shows if it is right",
};

/** A level in words. */
export const levelName = (level: Level): string => level.replace("_", " ");
/** Where an entry stands, in words. */
export const placeName = (level: Level | null): string => (level === null ? "in no level" : levelName(level));

const at = (level: Level) => LEVELS.indexOf(level);
/** The harder of two levels. */
export const harder = (a: Level, b: Level): Level => (at(a) <= at(b) ? a : b);

/** How hard work counts that leaves points open: normal at least, whatever it
 * was said to be. Whoever hands it out had to decide something, so whoever does
 * it can get that wrong. */
export const withOpenPoints = (level: Level, points: number): Level => (points > 0 ? harder(level, DEFAULT_LEVEL) : level);

/** One time Hattera started work at a harder level than it was given at. */
export type LevelRaise = { from: Level; to: Level } & (
  /** Its brief settles this many open points. */
  | { because: "open-points"; points: number }
  /** Of the last `of` checked results of such work on the model `key` names,
   * `misses` were wrong (learned-levels.ts). */
  | { because: "results"; key: PoolKey; misses: number; of: number });

/** Why, as a part of a sentence. It names no model. */
export const raiseReason = (raise: LevelRaise): string => (raise.because === "open-points"
  ? `its brief settles ${raise.points === 1 ? "an open point" : `${raise.points} open points`}`
  : `${raise.misses} of the last ${raise.of} checked results of such work were wrong`);

/** What whoever handed the work out is told of it; "" when nothing was raised,
 * so that an answer then is what it always was. */
export const raisedText = (raised: readonly LevelRaise[] | undefined): string =>
  (raised ?? []).map((raise) => ` It counts as ${levelName(raise.to)}, not ${levelName(raise.from)}: ${raiseReason(raise)}.`).join("");

/** Where work of high risk starts at the lowest. */
export const HIGH_RISK_LEVEL: Level = "hard";

/** The order the levels are tried in from `start`: itself, the ones above it
 * nearest first, then the ones below it nearest first. */
export function levelsFrom(start: Level): Level[] {
  const at = LEVELS.indexOf(start);
  return [start, ...LEVELS.slice(0, at).reverse(), ...LEVELS.slice(at + 1)];
}

// ── What the lead model reads (rnd section 7) ───────────────────────────
// Two texts, the same for every engine: which levels there are and what each
// is for, in the hand-off tool, and what each holds now, in route_preview.
// Both cost context at every hand-off, so together they stay under
// LEAD_LEVELS_LIMIT characters with all five levels.

/** A level the lead may name, with what it is for. */
export type OfferedLevels = Partial<Record<Level, string>>;

export const LEAD_LEVELS_LIMIT = 1_200;
/** Of that: the levels and what they are for. The rest is one line of facts
 * for each level (lead-routing.ts levelLine). */
const INSTRUCTION_LIMIT = 500;
const INSTRUCTION = "Judge by what can go wrong: small is not easy. Name no model. Not sure: normal.";

/** The levels to offer: those that hold something, and normal always. */
export const offeredLevels = (pool: Pick<PoolResponse, "groups" | "levelText">): OfferedLevels =>
  Object.fromEntries(LEVELS.filter((level) => level === DEFAULT_LEVEL || pool.groups[level].length > 0).map((level) => [level, pool.levelText[level]]));

/** A description as one plain line: it says what a level is for, and can
 * neither start a line of its own nor stand for another level. */
const plain = (text: string) => text.replace(/\s+/g, " ").trim();
const cut = (text: string, length: number) => (text.length <= length ? text : `${text.slice(0, Math.max(0, length - 1)).trimEnd()}…`);

/** The instruction, hardest level last. Long descriptions are shortened, the
 * longest first, until all fit. */
export function levelInstruction(offered: OfferedLevels): string {
  const levels = [...LEVELS].reverse().filter((level) => offered[level] !== undefined).map((level) => ({ level, text: plain(offered[level]!) }));
  const written = (longest: number) => [INSTRUCTION, ...levels.map(({ level, text }) => `- ${level}: ${cut(text, longest)}`)].join("\n");
  let longest = Math.max(0, ...levels.map(({ text }) => text.length));
  while (longest > 0 && written(longest).length > INSTRUCTION_LIMIT) longest -= 1;
  return written(longest);
}

/** The offered levels as they reach the process that serves the tools
 * (OMB_LEVELS), and back; anything that is not a level is left out, and with
 * none it is every level in Hattera's own words. */
export const levelsToEnv = (offered: OfferedLevels): string => JSON.stringify(offered);
export function levelsFromEnv(value: string | undefined): OfferedLevels {
  let raw: unknown;
  try {
    raw = JSON.parse(value ?? "null");
  } catch {
    raw = null;
  }
  const read = Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {}).filter((entry): entry is [Level, string] => isLevel(entry[0]) && typeof entry[1] === "string"));
  return Object.keys(read).length ? { [DEFAULT_LEVEL]: LEVEL_TEXT[DEFAULT_LEVEL], ...read } : LEVEL_TEXT;
}
