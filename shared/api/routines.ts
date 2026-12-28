// Contracts for routines: GET /api/routines (with their runs in a window)
// and PATCH /api/routines/:id.
import { z } from "zod";
import type { Routine, RoutineInput, RoutinePastVersion, RoutineRun, RoutineScheduleInput } from "../routines.ts";
import type { OfferedRead } from "../routine-reads.ts";
import { WATCH_TROUBLES, type AppStart, type OfferedStart, type RoutineEventRow } from "../routine-starts.ts";
import type { PastEvent, StartPast } from "../routine-tryout.ts";
import { recordWith, route } from "./contract.ts";

export interface RoutinesResponse {
  routines: Routine[];
  runs: RoutineRun[];
}

const routine = recordWith<Routine>("a routine", ["id", "name", "botId", "enabled"]);
const run = recordWith<RoutineRun>("a routine run", ["id", "routineId", "status", "scheduledFor"]);
const routines: z.ZodType<RoutinesResponse> = z.object({ routines: z.array(routine), runs: z.array(run) });

/** A change to a routine: any of its fields, or one of the two below alone. */
export type RoutinePatch = Partial<RoutineInput> & {
  /** The `updatedAt` of the routine the person was looking at. With it, a
   * change is refused when the routine has changed since. */
  seen?: number;
  /** Back to the earlier version whose `until` this is. */
  goBackTo?: number;
  /** The change that waits beside a routine that is on. */
  proposed?: "use" | "drop";
  /** With `enabled`: on again after its bot was archived (offByArchive). It
   * is not a yes to a change that waits for one. */
  again?: true;
};
export interface RoutineTimesPreview {
  next: number[];
  /** Whose clock the times are read on: the computer Hattera runs on. */
  timeZone: string;
  problem?: string;
}

export const routineRoutes = {
  /** `from` and `to` bound the runs, in epoch milliseconds. */
  list: route<undefined, { from?: number; to?: number }>()("GET", "/api/routines", routines),
  patch: route<RoutinePatch>()("PATCH", "/api/routines/:id", z.object({ routine })),
  versions: route()("GET", "/api/routines/:id/versions", z.object({ versions: z.array(recordWith<RoutinePastVersion>("an earlier version", ["version", "until"])) })),
  events: route()("GET", "/api/routines/:id/events", z.object({ events: z.array(recordWith<RoutineEventRow>("an event", ["id", "at", "outcome"])), missedAt: z.number().optional() })),
  preview: route<{ schedule: RoutineScheduleInput }>()("POST", "/api/routines/preview",
    z.object({ next: z.array(z.number()), timeZone: z.string(), problem: z.string().optional() }) satisfies z.ZodType<RoutineTimesPreview>),
  /** What can start a routine in an app, and what such a start would have seen lately. */
  starts: route()("GET", "/api/routines/starts", z.object({ starts: z.array(recordWith<OfferedStart>("a start in an app", ["app", "connection", "start"])) })),
  past: route<{ start: AppStart }>()("POST", "/api/routines/past", z.object({
    events: z.array(recordWith<PastEvent>("a past event", ["key", "at", "fields"])), more: z.literal(true).optional(), unknown: z.literal(true).optional(),
    trouble: z.object({ why: z.enum(WATCH_TROUBLES), app: z.string() }).optional(),
  }) satisfies z.ZodType<StartPast>),
  /** What Hattera can read from an app for a run. */
  reads: route()("GET", "/api/routines/reads", z.object({ reads: z.array(recordWith<OfferedRead>("something to get from an app", ["app", "connection", "read"])) })),
  /** The routines a person was shown, by id. */
  looked: route<{ ids: string[] }>()("POST", "/api/routines/looked", z.object({ ok: z.literal(true) })),
  /** What archived bots still have on: their routines and webhooks. */
  switchOffArchived: route()("POST", "/api/routines/switch-off-archived", z.object({ ok: z.literal(true) })),
} as const;
