// Random routines for the tests that send one through every way in and out.
// The numbers come from a seed, so a failure can be repeated.
import { LEVELS } from "../../shared/routing.ts";
import type { RoutineInput, RoutineSchedule } from "../../shared/routines.ts";

export function randomRoutine(seed: number, who: { botIds: string[]; groupId: string; leadId: string }): RoutineInput {
  let state = seed * 2_654_435_761 >>> 0;
  const next = (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
  const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;
  const maybe = <T>(value: T): T | undefined => next(2) ? value : undefined;
  const days = () => { const chosen = [0, 1, 2, 3, 4, 5, 6].filter(() => next(2)); return chosen.length && chosen.length < 7 ? chosen : [next(7)]; };
  const anchorAt = Date.UTC(2026, 11, 1 + next(28), next(24));
  const schedule: RoutineSchedule = pick([
    () => ({ type: "once" as const, at: anchorAt }),
    () => ({ type: "daily" as const, time: `${String(next(24)).padStart(2, "0")}:${String(next(60)).padStart(2, "0")}`, weekdays: days() }),
    () => ({ type: "cron" as const, expression: `${next(60)} ${next(24)} * * ${1 + next(5)}`, timeZone: pick(["UTC", "Europe/Amsterdam", "Asia/Tokyo"]) }),
    () => {
      const weekdays = maybe(days()), window = maybe({ start: "08:00", end: "18:00" }), endsAt = maybe(anchorAt + 90 * 86_400_000);
      return { type: "interval" as const, everyMinutes: 5 + next(200), anchorAt, ...(weekdays ? { weekdays } : {}), ...(window ? { window } : {}), ...(endsAt ? { endsAt } : {}) };
    },
  ])();
  const room = next(3) === 0;
  const routine: RoutineInput = {
    name: `Routine ${seed}`,
    prompt: `Do number ${next(1000)}.\n\n- With “quotes”, a list and an é.`,
    ...(room ? { target: "room-goal" as const, groupId: who.groupId, botId: who.leadId } : { target: "bot" as const, botId: pick(who.botIds) }),
    level: maybe(pick(LEVELS)),
    runOn: room ? "maus" : pick(["maus", "cloud"] as const),
    schedule,
    durationMinutes: 5 + next(236),
    timeoutMinutes: maybe(5 + next(236)),
    overlap: maybe("queue" as const),
    continuity: room ? undefined : maybe(true),
  };
  return Object.fromEntries(Object.entries(routine).filter(([, value]) => value !== undefined)) as unknown as RoutineInput;
}
