import type { RoutineCronSchedule } from "./routine-schedule.ts";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ORDER = ["", "first", "second", "third", "fourth", "fifth"];

/** What a familiar expression means. `month` counts from 1, `weekday` from Sunday = 0. */
export type CronMeaning = { time: string } & (
  | { kind: "daily" | "weekdays" | "monthlyLast" }
  | { kind: "monthly"; day: number }
  | { kind: "yearly"; month: number; day: number }
  | { kind: "weekly"; weekday: number }
  | { kind: "nth"; weekday: number; nth: 1 | 2 | 3 | 4 | 5 | "last" });

/** Reads familiar presets only; null for everything else.
 * This is presentation only, never a second parser or source of scheduling truth. */
export function cronMeaning(expression: string): CronMeaning | null {
  const [minute, hour, day = "", month = "", weekday = ""] = expression.trim().split(/\s+/);
  if (!/^\d+$/.test(minute ?? "") || !/^\d+$/.test(hour ?? "")) return null;
  const time = `${hour!.padStart(2, "0")}:${minute!.padStart(2, "0")}`;
  const monthDay = /^\d+$/.test(day) ? Number(day) : null;
  if (weekday === "*" && month === "*") {
    if (day === "*") return { kind: "daily", time };
    if (day === "L") return { kind: "monthlyLast", time };
    return monthDay === null ? null : { kind: "monthly", day: monthDay, time };
  }
  if (weekday === "*" && /^\d+$/.test(month) && monthDay !== null) {
    return MONTHS[Number(month) - 1] ? { kind: "yearly", month: Number(month), day: monthDay, time } : null;
  }
  if (day !== "*" || month !== "*") return null;
  if (weekday === "1-5" || weekday.toUpperCase() === "MON-FRI") return { kind: "weekdays", time };
  if (/^[0-7]$/.test(weekday)) return { kind: "weekly", weekday: Number(weekday) % 7, time };
  const nth = /^([0-7])#([1-5]|L)$/i.exec(weekday);
  if (!nth) return null;
  return { kind: "nth", weekday: Number(nth[1]) % 7, nth: nth[2]!.toUpperCase() === "L" ? "last" : Number(nth[2]) as 1 | 2 | 3 | 4 | 5, time };
}

/** In English, for bots and records. Screens say it in the person's language
 * (src/lib/schedule-label.ts). */
export function cronScheduleLabel(schedule: RoutineCronSchedule): string {
  const meaning = cronMeaning(schedule.expression);
  const words = (() => {
    switch (meaning?.kind) {
      case undefined: return `Cron ${schedule.expression}`;
      case "daily": return `Every day at ${meaning.time}`;
      case "weekdays": return `Every weekday at ${meaning.time}`;
      case "monthlyLast": return `Monthly on the last day at ${meaning.time}`;
      case "monthly": return `Monthly on day ${meaning.day} at ${meaning.time}`;
      case "yearly": return `Yearly on ${MONTHS[meaning.month - 1]} ${meaning.day} at ${meaning.time}`;
      case "weekly": return `Weekly on ${WEEKDAYS[meaning.weekday]} at ${meaning.time}`;
      case "nth": return `Monthly on the ${meaning.nth === "last" ? "last" : ORDER[meaning.nth]} ${WEEKDAYS[meaning.weekday]} at ${meaning.time}`;
    }
  })();
  return `${words} · ${schedule.timeZone}`;
}
