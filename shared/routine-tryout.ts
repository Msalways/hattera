/** Which of the events an app had lately would have started a routine: the
 * free look a person gets while they edit its conditions. It holds them
 * against the same conditions a run does, and nothing else: no model, and
 * nothing starts. The limits and the age of an event are not part of it. */
import { checkCondition, firstUnmet, type EventFields, type RoutineCondition } from "./routine-conditions.ts";
import type { WatchTrouble } from "./routine-starts.ts";

export interface PastEvent {
  key: string;
  at: number;
  fields: EventFields;
  /** The fields of which only the first part is here. */
  cut?: string[];
  /** The connected account did it itself, so it starts nothing. */
  own?: true;
}
/** What one start would have seen lately, newest first. */
export interface StartPast {
  events: PastEvent[];
  /** There was more than is given here. */
  more?: true;
  /** The app has no way to give what is past. */
  unknown?: true;
  /** It could not be read now. */
  trouble?: { why: WatchTrouble; app: string };
}
export const MOST_PAST = 100;

export interface TriedEvent {
  start: string;
  event: PastEvent;
  /** What keeps it from starting: a condition by its place, or its being the
   * account's own. Without it, it would have started the routine. */
  stoppedBy?: number | "own";
}
/** What a condition alone lets through of the events it is for. */
export type ConditionReach = "all" | "some" | "none";
export interface TryOut {
  events: TriedEvent[];
  /** How many of `of` would have started it. The account's own do not count. */
  would: number;
  of: number;
  /** For each condition; null where there was nothing to hold it against. */
  reach: (ConditionReach | null)[];
}

export function tryOut(conditions: readonly RoutineCondition[], pasts: readonly { start: string; events: readonly PastEvent[] }[]): TryOut {
  const events = pasts.flatMap(({ start, events }) => events.map((event): TriedEvent => {
    const stoppedBy = event.own ? "own" : firstUnmet(conditions, start, event.fields, event.cut)?.at;
    return { start, event, ...(stoppedBy === undefined ? {} : { stoppedBy }) };
  })).sort((a, b) => b.event.at - a.event.at);
  const others = events.filter(({ event }) => !event.own);
  return {
    events, of: others.length, would: others.filter(({ stoppedBy }) => stoppedBy === undefined).length,
    reach: conditions.map((condition) => {
      const its = others.filter(({ start }) => condition.start === undefined || condition.start === start);
      const passed = its.filter(({ event }) => checkCondition(condition, event.fields, event.cut) === "yes").length;
      return !its.length ? null : passed === its.length ? "all" : passed ? "some" : "none";
    }),
  };
}
