// A routine while its form is open: what the lines hold, and the one way from
// there to what is saved. The shared reader decides what is a routine; here
// its answer only gets the person's language.
import { MAX_CONDITIONS, needsValues, type RoutineCondition } from "../../../shared/routine-conditions";
import type { AppStart } from "../../../shared/routine-starts";
import type { ExtraRead } from "../../../shared/routine-reads";
import { holdsOutside, ROUTINE_FIELDS, ROUTINE_TEXT_MAX, readRoutineVersion, type RoutineLine, type RoutineProblem, type RoutineVersion } from "../../../shared/routine-version";
import type { Level } from "../../../shared/routing";
import { t } from "@/lib/i18n";
import type { Routine, RoutineContextAttachment, RoutineInput, RoutineRunOn } from "@/lib/routines";
import { readWhen, whenDraftFor, type WhenDraft, type WhenRead } from "./when-draft";

export interface RoutineDraft {
  name: string;
  text: string;
  /** What Hattera gets from an app before it runs. */
  reads: ExtraRead[];
  /** Its time, while `timed`. */
  when: WhenDraft;
  timed: boolean;
  /** What starts it in an app. One that is still being chosen has gaps. */
  starts: AppStart[];
  onlyIf: RoutineCondition[];
  /** Null: the usual limit. */
  perHour: number | null;
  perDay: number | null;
  /** Null: one bot does it. Else the room, "" while none is chosen. */
  groupId: string | null;
  /** The bot, or who leads in the room. */
  botId: string;
  level: Level | null;
  /** Null: the bot's main conversation. */
  resultsThreadId: string | null;
  continuity: boolean;
  overlap: "skip" | "queue";
  timeoutMinutes: number | null;
  runOn: RoutineRunOn;
  attachments: RoutineContextAttachment[];
}

export function draftOf(routine: Routine, at: number): RoutineDraft {
  return {
    name: routine.name, text: routine.prompt, reads: routine.reads ?? [], when: whenDraftFor(routine.schedule, at),
    groupId: routine.target === "room-goal" ? routine.groupId ?? "" : null, botId: routine.botId, level: routine.level ?? null,
    timed: Boolean(routine.schedule) || !routine.starts?.length, starts: routine.starts ?? [], onlyIf: routine.onlyIf ?? [],
    perHour: routine.perHour ?? null, perDay: routine.perDay ?? null,
    // One that text from outside reaches has a conversation of Hattera's for them.
    resultsThreadId: holdsOutside(routine) ? null : routine.resultsThreadId ?? null, continuity: routine.continuity === true, overlap: routine.overlap ?? "skip",
    timeoutMinutes: routine.timeoutMinutes ?? null, runOn: routine.runOn, attachments: routine.attachments ?? [],
  };
}

export function newDraft({ at, botId, runOn = "maus" }: { at: number; botId: string; runOn?: RoutineRunOn }): RoutineDraft {
  return {
    name: "", text: "", reads: [], when: whenDraftFor(undefined, at), timed: true, starts: [], onlyIf: [], perHour: null, perDay: null, groupId: null, botId, level: null,
    resultsThreadId: null, continuity: false, overlap: "skip", timeoutMinutes: null, runOn, attachments: [],
  };
}

/** What belongs together when two people change one routine. */
const TOGETHER: readonly (readonly (keyof RoutineDraft)[])[] = [
  ["name"], ["text"], ["when", "timed", "starts", "onlyIf", "reads"], ["perHour"], ["perDay"], ["groupId", "botId", "resultsThreadId"], ["level"], ["continuity"], ["overlap"], ["timeoutMinutes"], ["runOn", "attachments"],
];
/** The draft on top of a newer version: what the person changed since `was`
 * stays theirs, everything else is as it is `now`. */
export function rebase(draft: RoutineDraft, was: RoutineDraft, now: RoutineDraft): RoutineDraft {
  const mine = TOGETHER.filter((fields) => fields.some((field) => JSON.stringify(draft[field]) !== JSON.stringify(was[field]))).flat();
  return { ...now, ...Object.fromEntries(mine.map((field) => [field, draft[field]])) };
}

export interface LineProblem { line: RoutineLine; words: string }

export function problemWords({ field, code, message }: RoutineProblem): string {
  if (code === "too-long") return t("routines.problem.tooLong", { count: ROUTINE_TEXT_MAX });
  if (field === "when" && code === "not-for-room") return t("routines.start.botsOnly");
  if (code === "missing") {
    if (field === "name") return t("routines.problem.name");
    if (field === "do") return t("routines.problem.do");
    if (field === "who.botId") return t("routines.problem.who");
    if (field === "who.groupId") return t("routines.problem.room");
  }
  return t("routines.problem.other", { problem: message });
}
const lineOf = ({ field }: RoutineProblem): RoutineLine => (field === "other" ? null : ROUTINE_FIELDS[field].line) ?? "more";

/** With a time beside its starts, or another start, each condition names the
 * start it is for: a condition that held for every start goes to each of them. */
const pinned = ({ starts, onlyIf }: RoutineDraft): RoutineCondition[] =>
  onlyIf.flatMap((condition) => condition.start === undefined ? starts.map(({ id }) => ({ ...condition, start: id })) : [condition]);
/** Whether there is room for that when a start or a time is added. */
export const canPin = (draft: RoutineDraft): boolean => pinned(draft).length <= MAX_CONDITIONS;
export function withStart(draft: RoutineDraft, timed: boolean): Partial<RoutineDraft> {
  const id = [1, 2, 3, 4].map((at) => `start-${at}`).find((one) => !draft.starts.some((start) => start.id === one))!;
  return { starts: [...draft.starts, { kind: "app", id, app: "", start: "" }], onlyIf: pinned(draft), timed };
}
export const withTime = (draft: RoutineDraft): Partial<RoutineDraft> => ({ timed: true, onlyIf: pinned(draft) });
/** Without its last start in an app a routine has its time. */
export const withoutStart = (draft: RoutineDraft, id: string): Partial<RoutineDraft> => {
  const starts = draft.starts.filter((start) => start.id !== id);
  return { starts, onlyIf: starts.length ? draft.onlyIf.filter(({ start }) => start !== id) : [], timed: draft.timed || !starts.length,
    // Nothing happens any more that a read could be about.
    ...(starts.length ? {} : { reads: draft.reads.map((read) => read.args ? { ...read, args: Object.fromEntries(Object.entries(read.args).filter(([, arg]) => "value" in arg)) } : read) }) };
};

/** Something that does not go with text from outside, so that it is not saved
 * with a routine such text reaches. */
export const leavesBehind = ({ starts, reads, attachments, resultsThreadId, continuity, runOn }: RoutineDraft): boolean =>
  holdsOutside({ starts, reads }) && Boolean(attachments.length || resultsThreadId || continuity || runOn === "cloud");

/** The time the form holds, if it has one. */
export function readFormWhen(draft: RoutineDraft, now: number, saved?: { routine: Routine; draft: RoutineDraft }): WhenRead | { schedule: undefined } {
  if (!draft.timed) return { schedule: undefined };
  const schedule = saved?.routine.schedule;
  return readWhen(draft.when, now, saved && schedule && { schedule, draft: saved.draft.when });
}

export type DraftRead = { input: RoutineInput; version: RoutineVersion } | { problems: LineProblem[] };

/** What is still open about its starts and conditions, in the person's
 * language. Of each line the first thing only. */
function gaps({ starts, reads, onlyIf, timed }: RoutineDraft): LineProblem[] {
  const field = onlyIf.find(({ compare, values }) => needsValues(compare) && !values?.length)?.field;
  return [
    ...(starts.some(({ app, start }) => !app || !start) ? [{ line: "when" as const, words: t("routines.start.choose") }] : []),
    ...(reads.some(({ app, read }) => !app || !read) ? [{ line: "do" as const, words: t("routines.get.choose") }] : []),
    ...(field !== undefined ? [{ line: "onlyIf" as const, words: t("routines.if.noValue") }]
      : timed && onlyIf.some(({ start }) => start === undefined) ? [{ line: "onlyIf" as const, words: t("routines.if.noStart") }] : []),
  ];
}

/** What the form would save, or what is still wrong, by line. A room keeps
 * its results and files itself, and a routine that text from outside reaches has
 * none of them, so what does not go with either is left behind. */
export function readDraft(draft: RoutineDraft, now: number, saved?: { routine: Routine; draft: RoutineDraft }): DraftRead {
  const when = readFormWhen(draft, now, saved);
  const room = draft.groupId !== null, fromApp = draft.starts.length > 0, plain = !room && !holdsOutside(draft);
  const input = {
    name: draft.name, prompt: draft.text, target: room ? "room-goal" as const : "bot" as const,
    botId: draft.botId, groupId: room ? draft.groupId : null, level: draft.level,
    runOn: plain ? draft.runOn : "maus" as const, timeoutMinutes: draft.timeoutMinutes, overlap: draft.overlap,
    // A routine that runs once has no run before it.
    continuity: plain && draft.when.repeat !== "once" && draft.continuity,
    attachments: plain ? draft.attachments : [], resultsThreadId: plain ? draft.resultsThreadId : null,
    ...(fromApp || saved?.routine.starts?.length ? {
      starts: fromApp ? draft.starts : null, onlyIf: draft.onlyIf.length ? draft.onlyIf : null, perHour: fromApp ? draft.perHour : null, perDay: fromApp ? draft.perDay : null,
    } : {}),
    ...(draft.reads.length || saved?.routine.reads?.length ? { reads: draft.reads.length ? draft.reads : null } : {}),
    ...(!draft.timed && saved?.routine.schedule ? { schedule: null } : {}),
  };
  const open = gaps(draft);
  const read = readRoutineVersion({ ...input, schedule: "schedule" in when ? when.schedule : undefined }, { now });
  if (read.ok && "schedule" in when && !open.length) {
    const { schedule } = when;
    if (!schedule) return { input, version: read.version };
    // A change that leaves out a limit of an interval keeps it, so one that is gone is said.
    return { input: { ...input, schedule: schedule.type === "interval" ? { ...schedule, weekdays: schedule.weekdays ?? null, window: schedule.window ?? null, endsAt: schedule.endsAt ?? null } : schedule }, version: read.version };
  }
  const problems = [...open, ...(read.ok ? [] : read.problems.filter(({ field }) => field !== "when" || "schedule" in when).map((problem) => ({ line: lineOf(problem), words: problemWords(problem) }))
    .filter(({ line }) => !open.some((gap) => gap.line === line)))];
  return { problems: "problem" in when ? [...problems, { line: "when", words: [t(when.problem), when.detail].filter(Boolean).join(" ") }] : problems };
}

/** The limit a new routine gets that runs every few minutes, so that a run that hangs does not hold up all the next ones. */
export const INTERVAL_LIMIT_MINUTES = 30;
