import { activeLocale, t } from "@/lib/i18n";
import { atLocalTime } from "@/lib/routine-calendar";
import type { RoutineSchedule } from "@/lib/routines";
import { cronMeaning } from "../../shared/cron-label";

export function niceTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function niceDate(at: number): string {
  return new Date(at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
}

/** A change's timestamp for a list row: the time alone if it happened
 * today, else the date — one rule shared by the Overview's recent-changes
 * card and the History section so the same row never reads two ways. */
export function whenLabel(at: number): string {
  const date = new Date(at);
  const sameDay = new Date().toDateString() === date.toDateString();
  return sameDay ? niceTime(at) : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

const unit = (count: number, of: "minute" | "hour") => new Intl.NumberFormat(activeLocale(), { style: "unit", unit: of, unitDisplay: "short" }).format(count);

export function durationLabel(minutes: number): string {
  if (minutes < 60) return unit(minutes, "minute");
  if (minutes % 60 === 0) return unit(minutes / 60, "hour");
  return `${unit(Math.floor(minutes / 60), "hour")} ${unit(minutes % 60, "minute")}`;
}

export function intervalLabel(minutes: number): string {
  return minutes === 60 ? t("schedule.everyHour") : t("schedule.every", { time: durationLabel(minutes) });
}

/** A weekday's name, Sunday = 0. The first of January 2023 was a Sunday. */
export const dayName = (day: number, weekday: "short" | "long" = "short"): string =>
  new Date(2023, 0, 1 + day).toLocaleDateString(activeLocale(), { weekday });
export const monthName = (month: number): string => new Date(2023, month - 1, 1).toLocaleDateString(activeLocale(), { month: "long" });
const clock = (time: string) => niceTime(atLocalTime(Date.now(), time));
const weekdaysOnly = (days: readonly number[]) => days.join(",") === "1,2,3,4,5";

function intervalRestrictions(schedule: Extract<RoutineSchedule, { type: "interval" }>): string[] {
  const days = schedule.weekdays;
  return [
    ...(days && days.length < 7 ? [weekdaysOnly(days) ? t("schedule.weekdaysOnly") : days.map((day) => dayName(day)).join(", ")] : []),
    ...(schedule.window ? [`${clock(schedule.window.start)}–${clock(schedule.window.end)}`] : []),
    ...(schedule.endsAt == null ? [] : [t("schedule.until", { date: new Date(schedule.endsAt).toLocaleDateString(activeLocale(), { month: "short", day: "numeric", year: "numeric" }) })]),
  ];
}

function cronLabel(expression: string): string {
  const meaning = cronMeaning(expression);
  switch (meaning?.kind) {
    case undefined: return `Cron ${expression}`;
    case "daily": return t("schedule.daily", { time: meaning.time });
    case "weekdays": return t("schedule.weekdays", { time: meaning.time });
    case "weekly": return t("schedule.weekly", { day: dayName(meaning.weekday, "long"), time: meaning.time });
    case "monthly": return t("schedule.monthly", { day: meaning.day, time: meaning.time });
    case "monthlyLast": return t("schedule.monthlyLast", { time: meaning.time });
    case "yearly": return t("schedule.yearly", { date: new Date(2024, meaning.month - 1, meaning.day).toLocaleDateString(activeLocale(), { month: "long", day: "numeric" }), time: meaning.time });
    case "nth": return t("schedule.nth", { order: t(`schedule.nth.${meaning.nth}`), day: dayName(meaning.weekday, "long"), time: meaning.time });
  }
}

/** When something runs, in the person's language: "Every weekday at 9:00 AM". */
export function scheduleLabel(schedule: RoutineSchedule): string {
  if (schedule.type === "cron") return `${cronLabel(schedule.expression)} · ${schedule.timeZone}`;
  if (schedule.type === "once") return `${new Date(schedule.at).toLocaleDateString(activeLocale(), { weekday: "long", month: "long", day: "numeric" })}, ${niceTime(schedule.at)}`;
  if (schedule.type === "interval") return [intervalLabel(schedule.everyMinutes), ...intervalRestrictions(schedule)].join(" · ");
  const days = schedule.weekdays;
  const time = clock(schedule.time);
  if (days.length === 7) return t("schedule.daily", { time });
  if (weekdaysOnly(days)) return t("schedule.weekdays", { time });
  if (days.length === 1) return t("schedule.weekly", { day: dayName(days[0]!, "long"), time });
  return t("schedule.days", { days: days.map((day) => dayName(day)).join(", "), time });
}
