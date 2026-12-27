// What was switched on, field by field, so that a routine that is no longer
// that can be held, and can say in which fields it differs. A field that is
// not set leaves no mark: one that a later Hattera adds changes nothing here.
import { sha256Hex } from "./package-parts.ts";
import { canonical, fieldOf, ROUTINE_FIELD_NAMES, ROUTINE_FIELDS, type RoutineField, type RoutineVersion } from "../shared/routine-version.ts";

export type RoutineFingerprint = Partial<Record<RoutineField, string>>;

export function routineFingerprint(version: RoutineVersion): RoutineFingerprint {
  return Object.fromEntries(ROUTINE_FIELD_NAMES.flatMap((field) => {
    const value = ROUTINE_FIELDS[field].covered ? fieldOf(version, field) : undefined;
    return value === undefined ? [] : [[field, sha256Hex(canonical(value)).slice(0, 32)]];
  }));
}

/** The fields that are not what was switched on. */
export function differsFrom(fingerprint: RoutineFingerprint | undefined, version: RoutineVersion): RoutineField[] {
  const now = routineFingerprint(version);
  return ROUTINE_FIELD_NAMES.filter((field) => fingerprint?.[field] !== now[field]);
}
