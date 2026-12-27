// A routine manager as the routines screen uses it: what is made there is on
// unless it says otherwise, and every change is the person's own.
import { readFileSync } from "node:fs";

import { RoutineManager, type Routine, type RoutineInput, type RoutineWrite } from "../routines.ts";

export class PersonRoutines extends RoutineManager {
  override create(input: RoutineInput, write: RoutineWrite<"create"> = { by: "person" }): Routine {
    return super.create({ ...input, enabled: input?.enabled !== false }, write);
  }

  override update(id: string, patch: Partial<RoutineInput>, write: RoutineWrite<"update" | "pause" | "resume"> = { by: "person" }): Routine | null {
    return super.update(id, patch, write);
  }
}

/** The same routines file as Hattera wrote it before a routine had versions:
 * one flat record for each. Not written anywhere yet. */
export function earlierFile(manager: RoutineManager, file: string) {
  const saved = JSON.parse(readFileSync(file, "utf8")) as { routines: { id: string; installedPackage?: unknown }[]; runs: Record<string, any>[] };
  const routines = manager.listRoutines().map((routine): Record<string, any> => {
    const { switchedOn: _on, hold: _hold, missing: _missing, proposed: _proposed, madeFrom: _from, neverOn: _never, look: _look, pastVersions: _past, failureStreak: _streak, level: _level, ...row } = routine;
    const installedPackage = saved.routines.find(({ id }) => id === routine.id)?.installedPackage;
    return { ...row, ...(installedPackage ? { installedPackage } : {}) };
  });
  return { ...saved, version: 1, routines };
}
