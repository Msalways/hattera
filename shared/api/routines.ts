// Contracts for routines: GET /api/routines (with their runs in a window)
// and PATCH /api/routines/:id.
import { z } from "zod";
import type { Routine, RoutineInput, RoutineRun } from "../routines.ts";
import { recordWith, route } from "./contract.ts";

export interface RoutinesResponse {
  routines: Routine[];
  runs: RoutineRun[];
}

const routine = recordWith<Routine>("a routine", ["id", "name", "botId", "schedule", "enabled"]);
const run = recordWith<RoutineRun>("a routine run", ["id", "routineId", "status", "scheduledFor"]);
const routines: z.ZodType<RoutinesResponse> = z.object({ routines: z.array(routine), runs: z.array(run) });

export const routineRoutes = {
  /** `from` and `to` bound the runs, in epoch milliseconds. */
  list: route<undefined, { from?: number; to?: number }>()("GET", "/api/routines", routines),
  patch: route<Partial<RoutineInput>>()("PATCH", "/api/routines/:id", z.object({ routine })),
} as const;
