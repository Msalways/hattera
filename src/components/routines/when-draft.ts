// What the When line holds while it is edited, and the one way from there to
// a schedule and back. No React here, so every choice can be tested as a value.
import { cronChoiceFor, cronDraftFor, cronEditorValue, isCronChoice, type CronChoice, type CronDraft } from "@/components/routines/cron-editor";
import { fromLocalDateAndTime, addDays, atLocalTime, intervalAnchorForSave, nextIntervalForSave, startOfDay, toLocalDateInput, toLocalTimeInput } from "@/lib/routine-calendar";
import type { RoutineSchedule } from "@/lib/routines";
import type { LocaleKey } from "@/locales";
import { MAX_DATE_MS, parseSchedule } from "../../../shared/routine-when";

export type Repeat = "once" | "daily" | "weekdays" | "days" | "interval" | CronChoice;
export const REPEATS: readonly Repeat[] = ["once", "daily", "weekdays", "days", "interval", "monthly", "yearly", "cron"];
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const WEEKDAYS = [1, 2, 3, 4, 5];

export interface WhenDraft {
  repeat: Repeat;
  /** `once`: the day. */
  date: string;
  /** `once`, `daily`, `weekdays` and `days`: the time. */
  time: string;
  days: number[];
  every: number;
  intervalDays: number[];
  between: { start: string; end: string } | null;
  /** The last day of an interval. */
  lastDay: string | null;
  cron: CronDraft;
}

function repeatOf(schedule: RoutineSchedule): Repeat {
  if (schedule.type === "cron") return cronChoiceFor(schedule);
  if (schedule.type !== "daily") return schedule.type;
  return schedule.weekdays.length === 7 ? "daily" : schedule.weekdays.join(",") === WEEKDAYS.join(",") ? "weekdays" : "days";
}

/** `at` is the time a new routine starts from: the next hour, or the place in
 * the calendar a person pointed at. */
export function whenDraftFor(schedule: RoutineSchedule | undefined, at: number): WhenDraft {
  const from = schedule?.type === "once" ? schedule.at : schedule?.type === "daily" ? atLocalTime(at, schedule.time) : at;
  const interval = schedule?.type === "interval" ? schedule : undefined;
  return {
    repeat: schedule ? repeatOf(schedule) : "once",
    date: toLocalDateInput(from),
    time: toLocalTimeInput(from),
    days: schedule?.type === "daily" ? schedule.weekdays : [new Date(from).getDay()],
    every: interval?.everyMinutes ?? 30,
    intervalDays: interval?.weekdays ?? ALL_DAYS,
    between: interval?.window ? { ...interval.window } : null,
    lastDay: interval?.endsAt == null ? null : toLocalDateInput(interval.endsAt),
    cron: cronDraftFor(schedule?.type === "cron" ? schedule : undefined, from),
  };
}

export type WhenRead = { schedule: RoutineSchedule } | { problem: LocaleKey; detail?: string };

const CLOCK = /^\d{2}:\d{2}$/;
function endOfDay(date: string): number {
  const day = new Date(`${date}T00:00`);
  return day.setHours(23, 59, 59, 999);
}

/** The schedule a person chose, or what is wrong with it.
 *
 * `saved` is the schedule the draft was made from. Left as it is, it goes back
 * exactly as it was: a time keeps the seconds a clock field does not show, an
 * expression its own spelling and zone. */
export function readWhen(draft: WhenDraft, now: number, saved?: { schedule: RoutineSchedule; draft: WhenDraft }): WhenRead {
  if (saved && JSON.stringify(draft) === JSON.stringify(saved.draft)) return { schedule: saved.schedule };
  if (isCronChoice(draft.repeat)) {
    if (draft.repeat !== "cron" && !CLOCK.test(draft.cron.time)) return { problem: "routines.when.problem.time" };
    const { schedule, error } = cronEditorValue(draft.repeat, draft.cron, now);
    return schedule ? { schedule } : { problem: "routines.when.problem.bad", detail: error };
  }
  if (draft.repeat === "interval") return readInterval(draft, now, saved?.schedule);
  if (!CLOCK.test(draft.time)) return { problem: "routines.when.problem.time" };
  if (draft.repeat === "once") {
    const at = fromLocalDateAndTime(draft.date, draft.time);
    if (!Number.isFinite(at)) return { problem: "routines.when.problem.time" };
    return at > now ? { schedule: { type: "once", at } } : { problem: "routines.when.problem.past" };
  }
  const weekdays = draft.repeat === "daily" ? ALL_DAYS : draft.repeat === "weekdays" ? WEEKDAYS : draft.days;
  return weekdays.length ? { schedule: { type: "daily", time: draft.time, weekdays: [...weekdays].sort() } } : { problem: "routines.when.problem.noDays" };
}

function readInterval({ every, intervalDays, between, lastDay }: WhenDraft, now: number, saved?: RoutineSchedule): WhenRead {
  if (!Number.isInteger(every) || every < 5 || every > 1_440) return { problem: "routines.when.problem.minutes" };
  if (!intervalDays.length) return { problem: "routines.when.problem.noDays" };
  const current = saved?.type === "interval" ? saved : undefined;
  const endsAt = lastDay === null ? undefined : endOfDay(lastDay);
  if (endsAt !== undefined && !(endsAt >= nextIntervalForSave(now, every, current) && endsAt <= MAX_DATE_MS)) return { problem: "routines.when.problem.ends" };
  try {
    return { schedule: parseSchedule({
      type: "interval", everyMinutes: every, anchorAt: intervalAnchorForSave(now, every, current),
      ...(intervalDays.length < 7 ? { weekdays: [...intervalDays].sort() } : {}),
      ...(between ? { window: between } : {}),
      ...(endsAt === undefined ? {} : { endsAt }),
    }, now) };
  } catch {
    // Everything else about an interval was looked at above.
    return { problem: "routines.when.problem.hours" };
  }
}

/** A week from now, where a person who wants an end starts choosing it. */
export const inAWeek = (now: number): string => toLocalDateInput(addDays(startOfDay(now), 7));
