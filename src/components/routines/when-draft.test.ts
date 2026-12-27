import { describe, expect, it } from "vitest";
import type { RoutineSchedule } from "@/lib/routines";
import { inAWeek, readWhen, whenDraftFor, type WhenDraft } from "./when-draft";

// A Monday morning, on the clock of the computer that runs this.
const now = new Date(2026, 8, 7, 8, 12, 30).getTime();
const nine = new Date(2026, 8, 7, 9).getTime();
const fresh = whenDraftFor(undefined, nine);
const schedule = (draft: WhenDraft, saved?: RoutineSchedule) => {
  const read = readWhen(draft, now, saved && { schedule: saved, draft: whenDraftFor(saved, nine) });
  if (!("schedule" in read)) throw new Error(read.problem);
  return read.schedule;
};
const problem = (draft: WhenDraft) => { const read = readWhen(draft, now); return "problem" in read ? read.problem : null; };

describe("when a routine runs, in the form", () => {
  it("starts a new one once, at the time that was pointed at", () => {
    expect(fresh).toMatchObject({ repeat: "once", date: "2026-09-07", time: "09:00" });
    expect(schedule(fresh)).toEqual({ type: "once", at: nine });
  });

  it.each<[string, Partial<WhenDraft>, RoutineSchedule]>([
    ["every day", { repeat: "daily" }, { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }],
    ["weekdays", { repeat: "weekdays" }, { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }],
    ["some days", { repeat: "days", days: [5, 1] }, { type: "daily", time: "09:00", weekdays: [1, 5] }],
  ])("reads %s", (_name, patch, expected) => {
    expect(schedule({ ...fresh, ...patch })).toEqual(expected);
  });

  it("reads every few minutes with days, hours and an end", () => {
    const read = schedule({ ...fresh, repeat: "interval", every: 20, intervalDays: [1, 2], between: { start: "08:00", end: "18:00" }, lastDay: "2026-09-30" });
    expect(read).toMatchObject({ type: "interval", everyMinutes: 20, weekdays: [1, 2], window: { start: "08:00", end: "18:00" } });
    expect(new Date((read as { endsAt: number }).endsAt).getDate()).toBe(30);
  });

  it.each<[string, RoutineSchedule]>([
    ["a time with seconds", { type: "once", at: nine + 86_400_000 + 12_345 }],
    ["single days", { type: "daily", time: "07:15", weekdays: [2, 4] }],
    ["an interval", { type: "interval", everyMinutes: 25, anchorAt: nine - 77_000, weekdays: [1, 3], window: { start: "09:30", end: "17:00" }, endsAt: nine + 9 * 86_400_000 }],
    ["an expression of its own in another zone", { type: "cron", expression: "15 9-17/2 * * 1-5", timeZone: "America/New_York" }],
    ["a monthly one with odd spacing", { type: "cron", expression: "00 09   L * *", timeZone: "UTC" }],
    ["one that is in the past", { type: "once", at: now - 5_000 }],
  ])("gives back %s exactly when nothing about it was changed", (_name, saved) => {
    expect(schedule(whenDraftFor(saved, nine), saved)).toBe(saved);
  });

  it("keeps the rhythm of an interval when only its days change", () => {
    const saved: RoutineSchedule = { type: "interval", everyMinutes: 25, anchorAt: nine - 77_000 };
    expect(schedule({ ...whenDraftFor(saved, nine), intervalDays: [1, 2] }, saved)).toMatchObject({ anchorAt: saved.type === "interval" && saved.anchorAt, weekdays: [1, 2] });
  });

  it.each<[string, Partial<WhenDraft>, string]>([
    ["no time", { repeat: "daily", time: "" }, "routines.when.problem.time"],
    ["no time of a monthly one", { repeat: "monthly", cron: { ...fresh.cron, time: "" } }, "routines.when.problem.time"],
    ["a time that has passed", { date: "2026-09-06" }, "routines.when.problem.past"],
    ["no days", { repeat: "days", days: [] }, "routines.when.problem.noDays"],
    ["no days of an interval", { repeat: "interval", intervalDays: [] }, "routines.when.problem.noDays"],
    ["too short a gap", { repeat: "interval", every: 4 }, "routines.when.problem.minutes"],
    ["half a minute", { repeat: "interval", every: 7.5 }, "routines.when.problem.minutes"],
    ["an end before the next run", { repeat: "interval", lastDay: "2026-09-06" }, "routines.when.problem.ends"],
    ["a last day that was cleared", { repeat: "interval", lastDay: "" }, "routines.when.problem.ends"],
    ["hours that hold nothing", { repeat: "interval", between: { start: "09:00", end: "09:00" } }, "routines.when.problem.hours"],
    ["a wrong expression", { repeat: "cron", cron: { ...fresh.cron, expression: "not cron" } }, "routines.when.problem.bad"],
  ])("says what is wrong with %s", (_name, patch, expected) => {
    expect(problem({ ...fresh, ...patch })).toBe(expected);
  });

  it("proposes an end a week from now", () => {
    expect(inAWeek(now)).toBe("2026-09-14");
  });
});
