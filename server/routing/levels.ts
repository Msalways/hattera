// What each level of work is for, as the lead model reads it (lead-routing.ts)
// until the owner writes their own words (PoolPatch.levelText). By things
// that can be seen in the task, never by a feeling about it, and with no
// model, engine or vendor named.
import type { Level } from "../../shared/routing.ts";

export const LEVEL_TEXT: Record<Level, string> = {
  extra_hard: "a design others build on, a mistake that is costly or hard to undo, or hard work that already failed a check",
  hard: "several parts depend on each other, or the cause is not known",
  normal: "ordinary work with some decisions; when unsure",
  easy: "a known pattern in one place, with a clear end",
  very_easy: "one obvious change, nothing to decide, and a test or a look shows whether it is right",
};

/** A level in words. */
export const levelName = (level: Level): string => level.replace("_", " ");
