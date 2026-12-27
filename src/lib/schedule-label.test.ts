import { describe, expect, it } from "vitest";

import { intervalLabel, scheduleLabel, whenLabel } from "./schedule-label";

describe("schedule labels", () => {
  it.each([
    ["0 9 1 * *", "Monthly on day 1 at 09:00"],
    ["30 8 L * *", "Monthly on the last day at 08:30"],
    ["0 9 1 1 *", "Yearly on January 1 at 09:00"],
    ["0 9 * * 1#2", "Monthly on the second Monday at 09:00"],
    ["0 9 * * 1-5", "Every weekday at 09:00"],
    ["0 9 1 * 1", "Cron 0 9 1 * 1"],
    ["*/15 9-17 * * 1-5", "Cron */15 9-17 * * 1-5"],
  ])("labels %s without inventing a meaning for arbitrary expressions", (expression, description) => {
    const schedule = { type: "cron" as const, expression, timeZone: "Asia/Kolkata" };
    expect(scheduleLabel(schedule)).toBe(`${description} · Asia/Kolkata`);
  });
  it("keeps the days, hours and end of an interval", () => {
    const schedule = { type: "interval" as const, everyMinutes: 5, anchorAt: 0,
      weekdays: [1, 2, 3, 4, 5], window: { start: "09:00", end: "17:00" },
      endsAt: new Date(2026, 8, 30, 23, 59).getTime() };
    const label = scheduleLabel(schedule);
    expect(label).toMatch(/^Every 5 min · weekdays · /);
    expect(label).toMatch(/ · until .*2026$/);
  });
  it("names intervals", () => {
    expect(intervalLabel(5)).toBe("Every 5 min");
    expect(intervalLabel(60)).toBe("Every hour");
    expect(intervalLabel(120)).toBe("Every 2 hr");
    expect(intervalLabel(90)).toBe("Every 1 hr 30 min");
  });

  it("says in words when something runs", () => {
    expect(scheduleLabel({ type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] })).toMatch(/^Every weekday at /);
    expect(scheduleLabel({ type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] })).toMatch(/^Every day at /);
    expect(scheduleLabel({ type: "daily", time: "09:00", weekdays: [3] })).toMatch(/^Every Wednesday at /);
    expect(scheduleLabel({ type: "daily", time: "09:00", weekdays: [1, 3] })).toMatch(/^Mon, Wed at /);
    expect(scheduleLabel({ type: "once", at: new Date(2026, 8, 5, 12).getTime() })).toMatch(/September 5, /);
  });

  it("labels a change by time today and by date otherwise", () => {
    const now = Date.now();
    expect(whenLabel(now)).toBe(new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    const lastYear = new Date(now);
    lastYear.setFullYear(lastYear.getFullYear() - 1);
    expect(whenLabel(lastYear.getTime())).toBe(
      lastYear.toLocaleDateString([], { month: "short", day: "numeric" }),
    );
  });
});
