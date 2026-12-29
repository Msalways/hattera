/** Routine wire shapes — the routine and run records as they ride the REST
 * snapshot and the `routine` / `routine.run` live frames. Moved verbatim
 * from the client's hand-maintained mirrors (src/lib/routines.ts) so the
 * frame union and every client consumer share one home; the client file
 * re-exports these under the same names. */
import type { RoutineCondition } from "./routine-conditions.ts";
import type { ExtraRead, ReadCut } from "./routine-reads.ts";
import type { AppStart, StoreTrouble, WatchTrouble } from "./routine-starts.ts";
import type { Level } from "./routing.ts";
import type { RoutineCronSchedule } from "./routine-schedule.ts";
import type { RoutineField, RoutineMadeFrom, RoutineVersion } from "./routine-version.ts";

export interface RoutineIntervalWindow {
  start: string;
  end: string;
}

export type RoutineSchedule =
  | RoutineCronSchedule
  | { type: "once"; at: number }
  | { type: "daily"; time: string; weekdays: number[] }
  | {
    type: "interval";
    everyMinutes: number;
    anchorAt: number;
    /** Local weekdays (Sunday = 0). Missing means every day. */
    weekdays?: number[];
    /** Local wall-clock window. Missing means all day. */
    window?: RoutineIntervalWindow;
    /** Inclusive epoch-millisecond cutoff. Missing means never. */
    endsAt?: number;
  };

export type RoutineScheduleInput =
  | Extract<RoutineSchedule, { type: "once" | "daily" | "cron" }>
  | {
    type: "interval";
    everyMinutes: number;
    anchorAt: number;
    /** `null` explicitly restores the every-day default on updates. */
    weekdays?: number[] | null;
    /** `null` explicitly restores the all-day default on updates. */
    window?: RoutineIntervalWindow | null;
    /** `null` explicitly removes an existing end date on updates. */
    endsAt?: number | null;
  };

export type RoutineRunOn = "maus" | "cloud";

export type RoutineTarget = "bot" | "room-goal";
export type RoutineGoalStatus =
  | "completed"
  | "needs-input"
  | "blocked"
  | "limit-reached"
  | "paused"
  | "stopped"
  | "failed";

export interface RoutineContextAttachment {
  id: string;
  kind: "file" | "image";
  name: string;
  path: string;
  size: number;
}

export type RoutineRunTrigger = "schedule" | "manual" | "webhook" | "app";

export type RoutineRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "missed";

/** The statuses both failure indicators count: a run that went wrong and has
 * not been acknowledged. One home so the sidebar dot, the errors pill, the
 * logs filter and the bulk-seen sweep cannot drift apart. */
export const ROUTINE_PROBLEM_STATUSES: readonly RoutineRunStatus[] = ["failed", "missed"];

export function isRoutineProblemRun(run: { status: RoutineRunStatus }): boolean {
  return ROUTINE_PROBLEM_STATUSES.includes(run.status);
}

/** The logs view's status filter: every run, the composite problem set the
 * indicators count, or one exact status. */
export type RoutineRunStatusFilter = "all" | "problems" | RoutineRunStatus;

/** Why a routine that is on does not run. Looked at again at each of its times. */
export type RoutineHoldReason =
  /** It is not what was switched on: `fields` differ. */
  | "changed"
  /** Every model of its level waits for the person's yes to spending money. */
  | "needs-yes"
  /** No model of its level can run now. */
  | "no-model"
  /** Hattera chooses no models here, so there are no levels. */
  | "levels-off";
export interface RoutineHold {
  reason: RoutineHoldReason;
  since: number;
  fields?: RoutineField[];
}

/** Who switched a routine on. `before`: it was on already when Hattera began
 * to keep this. */
export type RoutineSwitchedOnBy = "person" | "bot" | "before";

export interface RoutinePastVersion {
  version: RoutineVersion;
  /** When another one took its place. */
  until: number;
  switchedOn?: { by: RoutineSwitchedOnBy; at: number };
}

/** A routine as clients read it: the fields of the version that is in use, or
 * of the one that would be when it is off. */
export interface Routine {
  id: string;
  name: string;
  prompt: string;
  target: RoutineTarget;
  botId: string;
  groupId?: string;
  /** Picks the model from the person's groups at every run. Missing means the bot's own. */
  level?: Level;
  runOn: RoutineRunOn;
  enabled: boolean;
  /** Its time. A routine without one starts from an app. */
  schedule?: RoutineSchedule;
  /** What starts it in an app. */
  starts?: AppStart[];
  /** What must be true of an event; all of them. */
  onlyIf?: RoutineCondition[];
  /** How many events may start it. Missing means START_LIMITS. */
  perHour?: number;
  perDay?: number;
  /** What Hattera reads from an app before each run. */
  reads?: ExtraRead[];
  /** Text from outside reaches its runs, so they are confined. */
  confined?: true;
  /** Its app cannot be watched now, since when and why. */
  notWatching?: { since: number; why: WatchTrouble; app: string; file?: StoreTrouble };
  /** It went off by itself, since watching its app could not begin. */
  wentOff?: { at: number; why: WatchTrouble; app: string };
  durationMinutes: number;
  /** Optional wall-clock safety limit. Missing means the run is unlimited. */
  timeoutMinutes?: number;
  overlap?: "skip" | "queue";
  /** Each run starts with the previous run's report. */
  continuity?: boolean;
  skippedRuns?: number;
  lastSkippedAt?: number;
  failureStreak?: number;
  attachments?: RoutineContextAttachment[];
  sourceThreadId?: string;
  resultsThreadId?: string;
  switchedOn?: { by: RoutineSwitchedOnBy; at: number };
  hold?: RoutineHold;
  /** What it lacks to be switched on: its bot or its room is gone. */
  missing?: RoutineField[];
  /** It is on, and none of its runs starts, since its bot is archived. */
  botArchived?: true;
  /** A change that waits beside the version in use. */
  proposed?: RoutineVersion;
  madeFrom?: RoutineMadeFrom;
  /** It has not been on yet. */
  neverOn?: true;
  /** It was on when its bot was archived, which switched it off. Until
   * somebody switches it on or off. */
  offByArchive?: true;
  /** A bot made it by itself before Hattera said so. Until the person has looked. */
  look?: true;
  /** How many earlier versions there are to go back to. */
  pastVersions?: number;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  routineName: string;
  prompt?: string;
  durationMinutes?: number;
  timeoutMinutes?: number;
  attachments?: RoutineContextAttachment[];
  target: RoutineTarget;
  goalStatus?: RoutineGoalStatus;
  botId: string;
  groupId?: string;
  runOn: RoutineRunOn;
  level?: Level;
  /** With a level: the model each bot of this run got, by bot id. */
  models?: Record<string, { instanceId: string; model: string; variant?: string }>;
  scheduledFor: number;
  status: RoutineRunStatus;
  manual: boolean;
  /** First tick a queued run was skipped because its target bot or room was
   * busy. Waiting behind a busy target is unbounded, so this is what shows
   * the wait instead of leaving the run looking freshly queued. */
  deferredAt?: number;
  /** When the one notice about that wait was raised, so restarts stay quiet. */
  deferredNoticeAt?: number;
  triggerSource?: RoutineRunTrigger;
  webhookId?: string;
  deliveryId?: string;
  /** The events it was started for, by id (server/routine-events/store.ts). */
  events?: string[];
  /** The start they came from, as it was then. */
  start?: AppStart;
  /** What Hattera reads for it before it starts. */
  reads?: ExtraRead[];
  /** What of those reads it did not get, said above its report. */
  cuts?: ReadCut[];
  /** Text from outside reaches it: its conversations are marked, and what it
   * may do is bounded (server/outside-text.ts). */
  confined?: true;
  /** Room task created for a team-goal run. */
  executionThreadId?: string;
  sourceThreadId?: string;
  resultsThreadId?: string;
  threadId?: string;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  error?: string;
  /** Concise, redacted question or approval reason while status is waiting. */
  attention?: string;
  cost?: number | null;
  denials?: string[];
  createdAt: number;
  seenAt?: number;
}

export interface RoutineInput {
  name: string;
  prompt: string;
  target?: RoutineTarget;
  botId: string;
  groupId?: string | null;
  /** `null` goes back to the bot's own model. */
  level?: Level | null;
  runOn?: RoutineRunOn;
  enabled?: boolean;
  /** Its time; `null` takes it away. A routine needs this or `starts`. */
  schedule?: RoutineScheduleInput | null;
  /** The whole list; `null` or none takes them away. */
  starts?: AppStart[] | null;
  onlyIf?: RoutineCondition[] | null;
  /** The whole list; `null` or none takes them away. */
  reads?: ExtraRead[] | null;
  /** `null` goes back to the usual limit. */
  perHour?: number | null;
  perDay?: number | null;
  durationMinutes?: number;
  /** `null` explicitly removes the limit; omission preserves it on updates. */
  timeoutMinutes?: number | null;
  overlap?: "skip" | "queue";
  /** Each run starts with the previous run's report. */
  continuity?: boolean;
  attachments?: RoutineContextAttachment[];
  /** Omission preserves routing; null resets it to the bot's main thread. */
  resultsThreadId?: string | null;
}
