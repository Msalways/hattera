import { describe, expect, it } from "vitest";
import { cronChoiceFor, cronDraftFor, cronEditorValue } from "./cron-editor";
import { nextCronRuns, type RoutineCronSchedule } from "../../../shared/routine-schedule";

const after = Date.parse("2026-01-10T12:00:00Z");
const schedule: RoutineCronSchedule = { type: "cron", expression: "0 9 L * *", timeZone: "America/New_York" };

describe("cron routine editor", () => {
  it("opens monthly and yearly presets in their saved zone, not the viewer's", () => {
    expect(cronChoiceFor(schedule)).toBe("monthly");
    expect(cronDraftFor(schedule, after)).toMatchObject({ day: "L", time: "09:00", timeZone: "America/New_York" });
    const yearly = { ...schedule, expression: "30 18 15 12 *" };
    expect(cronChoiceFor(yearly)).toBe("yearly");
    expect(cronDraftFor(yearly, after)).toMatchObject({ day: "15", month: "12", time: "18:30" });
    expect(cronChoiceFor({ ...schedule, expression: "15 9-17/2 * * 1-5" })).toBe("cron");
  });

  it("makes a monthly last-day and a yearly leap-day schedule", () => {
    const draft = cronDraftFor(schedule, after);
    const monthly = cronEditorValue("monthly", draft, after).schedule!;
    expect(nextCronRuns(monthly, after, 3).map(at => new Date(at).toISOString())).toEqual([
      "2026-01-31T14:00:00.000Z", "2026-02-28T14:00:00.000Z", "2026-03-31T13:00:00.000Z",
    ]);
    const leap = cronEditorValue("yearly", { ...draft, month: "2", day: "29", timeZone: "UTC" }, after).schedule!;
    expect(leap).toEqual({ type: "cron", expression: "0 9 29 2 *", timeZone: "UTC" });
    expect(new Date(nextCronRuns(leap, after, 1)[0]).getUTCFullYear()).toBe(2028);
  });

  it("says what is wrong with an expression, an impossible date or a zone", () => {
    const draft = cronDraftFor(schedule, after);
    for (const patch of [{ expression: "not cron" }, { expression: "0 9 31 2 *" }, { timeZone: "Not/AZone" }]) {
      const result = cronEditorValue("cron", { ...draft, ...patch }, after);
      expect(result.schedule).toBeNull();
      expect(result.error).not.toBe("");
    }
  });
});
