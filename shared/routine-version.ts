/** The one shape of a routine, and its one reader.
 *
 * A routine holds versions of itself: the one in use, one that waits, and the
 * last ones that ran. The form, a bot's request, a package, a team backup, a
 * bot template and files saved by earlier versions of Hattera are all read
 * here, by `readRoutineVersion`, which gives a version or a list of what is
 * wrong with it.
 *
 * ROUTINE_FIELDS has one line per field. A field without a line does not
 * compile, and the tests send every field through every way in and out. */
import { isLevel, type Level } from "./routing.ts";
import { MAX_CONDITIONS, readCondition, type RoutineCondition } from "./routine-conditions.ts";
import { readAppStart, START_LIMITS, type AppStart } from "./routine-starts.ts";
import { MAX_READS, readExtraRead, usesFields, type ExtraRead } from "./routine-reads.ts";
import { parseSchedule } from "./routine-when.ts";
import type { RoutineContextAttachment, RoutineRunOn, RoutineSchedule, RoutineScheduleInput } from "./routines.ts";

/** What starts a routine. The list of kinds is open. */
export type RoutineStart = { kind: "time"; schedule: RoutineSchedule } | AppStart;
export interface RoutineStep {
  text: string;
  /** "Also get": what Hattera reads from an app before it. At most MAX_READS. */
  reads?: ExtraRead[];
}

/** Who prepared a version. Hattera sets it. */
export interface RoutineMadeFrom {
  by: "person" | "bot" | "package" | "backup" | "template";
  /** The conversation a bot prepared it in. */
  threadId?: string;
  /** The package or backup it came with, as it names itself. */
  name?: string;
}

export interface RoutineVersion {
  name: string;
  /** At most MAX_STARTS, and one time among them. */
  when: RoutineStart[];
  /** What must be true of an event; all of them. */
  onlyIf?: RoutineCondition[];
  who: {
    /** The bot, or the lead when `groupId` names a room. */
    botId: string;
    groupId?: string;
    /** Picks the model from the person's own groups at every run. Without it
     * the bot's own model is used. */
    level?: Level;
  };
  /** At most MAX_STEPS. */
  do: RoutineStep[];
  after: {
    /** The conversation a person chose for the results. Without it they go to
     * the bot's main one. */
    resultsThreadId?: string;
    /** Each run gets the report of the one before. */
    continuity?: true;
    /** One run waits while the last is still working. Without it that time is skipped. */
    overlap?: "queue";
    timeoutMinutes?: number;
    /** How many events may start it. Without them, START_LIMITS. */
    perHour?: number;
    perDay?: number;
  };
  more: {
    runOn: RoutineRunOn;
    attachments?: RoutineContextAttachment[];
    /** The old calendar length. Still read and kept, no longer shown. */
    durationMinutes: number;
  };
  madeFrom?: RoutineMadeFrom;
}

/** Lists on purpose: more starts and steps raise a number, not the shape. */
export const MAX_STARTS = 3;
export const MAX_STEPS = 1;
/** How many earlier versions a routine keeps. */
export const MAX_PAST_VERSIONS = 10;
export const ROUTINE_NAME_MAX = 80;
export const ROUTINE_TEXT_MAX = 20_000;
export const ROUTINE_ATTACHMENTS_MAX = 50;
export const ROUTINE_MINUTES = { min: 5, max: 240 } as const;

type Part = "who" | "after" | "more";
export type RoutineField = Exclude<keyof RoutineVersion, Part> | { [P in Part]: `${P}.${keyof RoutineVersion[P] & string}` }[Part];
type FieldValue<F extends RoutineField> = F extends `${infer P extends Part}.${infer K}`
  ? K extends keyof RoutineVersion[P] ? RoutineVersion[P][K] : never
  : F extends keyof RoutineVersion ? RoutineVersion[F] : never;

/** The lines of the form and the card. */
export type RoutineLine = "name" | "when" | "onlyIf" | "who" | "do" | "after" | "more";

/** `unknown`: something this Hattera has no field for. `not-from-app`: it does
 * not go with a start in an app. */
export type RoutineProblemCode = "unknown" | "missing" | "invalid" | "too-long" | "too-many" | "not-for-room" | "not-in-cloud" | "not-from-app";
export interface RoutineProblem {
  field: RoutineField | "other";
  code: RoutineProblemCode;
  message: string;
}
class FieldProblem extends Error {
  readonly code: RoutineProblemCode;
  constructor(code: RoutineProblemCode, message: string) {
    super(message);
    this.code = code;
  }
}
const wrong = (code: RoutineProblemCode, message: string): never => { throw new FieldProblem(code, message); };

interface FieldLine<V> {
  /** Its value in the one normal form, `undefined` for not set, or a FieldProblem. */
  read(value: unknown, now: number): V | undefined;
  /** Where it stands on the form and the card; null for what is not shown. */
  line: RoutineLine | null;
  /** Its name in requests, in packages, backups and templates, and in files
   * saved before a routine had versions. */
  flat: string;
  /** Its name in a bot's tool; null while the tool has no word for it. */
  tool: string | null;
  /** What ran is what was saved: a change of it by anything but the person or
   * their bot puts the routine on hold. */
  covered: boolean;
  /** `hattera`: no form, tool or file can set it. */
  setBy: "person" | "hattera";
  /** Goes along in a package, a backup and a template. */
  travels: boolean;
  /** What a new routine without it means. A change without it keeps what is there. */
  leftOut: "refused" | "not set" | "default";
  /** What null or nothing in it means. */
  empty: "refused" | "not set" | "default";
  /** What a value Hattera does not know means. */
  unknown: "refused" | "not set" | "default";
  /** Without it the routine would run when it should not: a saved one that
   * cannot be read takes the whole routine with it. */
  guards?: true;
}

const optionalId = (value: unknown, message: string): string | undefined => {
  if (value == null) return undefined;
  if (typeof value !== "string") return wrong("invalid", message);
  return value.trim() || undefined;
};

const readLimit = (value: unknown): number | undefined => {
  if (value == null) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= START_LIMITS.max) return value;
  return wrong("invalid", `Use a whole number from 1 to ${START_LIMITS.max.toLocaleString("en-US")} for how often it may start`);
};

export function readAttachments(value: unknown): RoutineContextAttachment[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > ROUTINE_ATTACHMENTS_MAX) return wrong("too-many", `Add no more than ${ROUTINE_ATTACHMENTS_MAX} attachments`);
  const ids = new Set<string>();
  const text = (item: unknown, max: number) => {
    const clean = typeof item === "string" ? item.trim() : "";
    return clean && clean.length <= max && !clean.includes("\0") ? clean : wrong("invalid", "Choose a valid attachment");
  };
  return value.map((candidate) => {
    const item = (candidate && typeof candidate === "object" ? candidate : {}) as Partial<RoutineContextAttachment>;
    if ((item.kind !== "file" && item.kind !== "image") || typeof item.size !== "number" || !Number.isFinite(item.size) || item.size < 0) {
      return wrong("invalid", "Choose a valid attachment");
    }
    const clean = { id: text(item.id, 200), kind: item.kind, name: text(item.name, 255), path: text(item.path, 4_096), size: item.size };
    if (ids.has(clean.id)) wrong("invalid", "Each attachment must be unique");
    ids.add(clean.id);
    return clean;
  });
}

/** One line per field, in the order problems are told. */
export const ROUTINE_FIELDS: { [F in RoutineField]: FieldLine<FieldValue<F>> } = {
  name: {
    read: (value) => (typeof value === "string" ? value : "").trim().slice(0, ROUTINE_NAME_MAX).trimEnd() || wrong("missing", "Give the routine a name"),
    line: "name", flat: "name", tool: "name", covered: true, setBy: "person", travels: true, leftOut: "refused", empty: "refused", unknown: "refused",
  },
  do: {
    read: (value) => {
      const steps = Array.isArray(value) ? value : [];
      if (steps.length > MAX_STEPS) wrong("too-many", `A routine has at most ${MAX_STEPS} step`);
      const given = (steps[0] as Partial<RoutineStep> | undefined)?.text;
      const text = typeof given === "string" ? given.trim() : "";
      if (!text) return wrong("missing", "Tell the bot what to do");
      if (text.length > ROUTINE_TEXT_MAX) return wrong("too-long", `Use at most ${ROUTINE_TEXT_MAX.toLocaleString("en-US")} characters for what to do`);
      const { reads } = steps[0] as Partial<RoutineStep>;
      if (reads == null) return [{ text }];
      if (!Array.isArray(reads)) return wrong("invalid", "What to get for this routine cannot be read");
      if (reads.length > MAX_READS) return wrong("too-many", `A routine gets at most ${MAX_READS} things from an app`);
      try { return [{ text, ...(reads.length ? { reads: reads.map(readExtraRead) } : {}) }]; }
      catch (error) { return wrong("invalid", (error as Error).message); }
    },
    line: "do", flat: "prompt", tool: "instructions", covered: true, setBy: "person", travels: true, leftOut: "refused", empty: "refused", unknown: "refused",
  },
  "who.botId": {
    read: (value) => (typeof value === "string" ? value.trim() : "") || wrong("missing", "Choose a bot"),
    line: "who", flat: "botId", tool: "for_bot_id", covered: true, setBy: "person", travels: true, leftOut: "refused", empty: "refused", unknown: "refused",
  },
  "who.groupId": {
    read: (value) => optionalId(value, "Choose a room for this goal"),
    line: "who", flat: "groupId", tool: null, covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "who.level": {
    read: (value) => value == null || value === "" ? undefined : isLevel(value) ? value : wrong("invalid", "Choose one of the levels"),
    line: "who", flat: "level", tool: null, covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "more.runOn": {
    read: (value) => value == null || value === "maus" ? "maus" : value === "cloud" ? "cloud" : wrong("invalid", "Choose where this routine runs"),
    line: "more", flat: "runOn", tool: "run_on", covered: true, setBy: "person", travels: true, leftOut: "default", empty: "default", unknown: "refused",
  },
  "more.attachments": {
    read: (value) => { const list = readAttachments(value); return list.length ? list : undefined; },
    line: "more", flat: "attachments", tool: null, covered: true, setBy: "person", travels: false, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "after.timeoutMinutes": {
    read: (value) => {
      if (value == null) return undefined;
      if (typeof value === "number" && Number.isInteger(value) && value >= ROUTINE_MINUTES.min && value <= ROUTINE_MINUTES.max) return value;
      return wrong("invalid", `Run limit must be a whole number from ${ROUTINE_MINUTES.min} to ${ROUTINE_MINUTES.max} minutes`);
    },
    line: "after", flat: "timeoutMinutes", tool: "timeout_minutes", covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "after.overlap": {
    read: (value) => value == null || value === "skip" ? undefined : value === "queue" ? "queue" : wrong("invalid", "Choose skip or queue for overlapping runs"),
    line: "after", flat: "overlap", tool: "overlap", covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "after.continuity": {
    read: (value) => value == null || value === false ? undefined : value === true ? true : wrong("invalid", "Choose whether each run gets the last report"),
    line: "after", flat: "continuity", tool: "continuity", covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "after.resultsThreadId": {
    read: (value) => optionalId(value, "Choose a visible results thread belonging to this bot"),
    line: "after", flat: "resultsThreadId", tool: null, covered: true, setBy: "person", travels: false, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "more.durationMinutes": {
    read: (value) => Math.min(ROUTINE_MINUTES.max, Math.max(ROUTINE_MINUTES.min, Math.round(Number(value) || 30))),
    line: null, flat: "durationMinutes", tool: null, covered: true, setBy: "person", travels: true, leftOut: "default", empty: "default", unknown: "default",
  },
  "after.perHour": {
    read: readLimit,
    line: "after", flat: "perHour", tool: null, covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  "after.perDay": {
    read: readLimit,
    line: "after", flat: "perDay", tool: null, covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
  },
  when: {
    read: (value, now) => {
      const starts = Array.isArray(value) ? value : [];
      if (!starts.length) return wrong("missing", "Choose when this routine runs");
      if (starts.length > MAX_STARTS) wrong("too-many", `A routine has at most ${MAX_STARTS} starts`);
      if (starts.filter((start) => start?.kind === "time").length > 1) wrong("too-many", "A routine has at most one time");
      const read = starts.map((start: Record<string, unknown> | null, at): RoutineStart => {
        if (start?.kind !== "app" && (start?.kind !== "time" || start.schedule == null)) return wrong(start?.kind === "time" ? "missing" : "invalid", "Choose a supported schedule");
        try {
          // Counted without the time, so that adding one renames no start.
          return start.kind === "app" ? readAppStart(start, starts.slice(0, at).filter((one) => one?.kind === "app").length) : { kind: "time", schedule: parseSchedule(start.schedule as RoutineScheduleInput, now) };
        } catch (error) { return wrong("invalid", (error as Error).message); }
      });
      const apps = read.filter((start) => start.kind === "app");
      if (new Set(apps.map(({ id }) => id)).size < apps.length) wrong("invalid", "Two starts of this routine have the same name");
      // Each of its events would start the routine twice.
      if (new Set(apps.map(startKey)).size < apps.length) wrong("invalid", "Two starts of this routine are the same");
      return read;
    },
    line: "when", flat: "schedule", tool: "schedule", covered: true, setBy: "person", travels: true, leftOut: "refused", empty: "refused", unknown: "refused",
  },
  onlyIf: {
    read: (value) => {
      if (value == null) return undefined;
      if (!Array.isArray(value)) return wrong("invalid", "The conditions cannot be read");
      if (value.length > MAX_CONDITIONS) wrong("too-many", `A routine has at most ${MAX_CONDITIONS} conditions`);
      try { return value.length ? value.map(readCondition) : undefined; }
      catch (error) { return wrong("invalid", (error as Error).message); }
    },
    line: "onlyIf", flat: "onlyIf", tool: null, covered: true, setBy: "person", travels: true, leftOut: "not set", empty: "not set", unknown: "refused",
    guards: true,
  },
  madeFrom: {
    read: (value) => {
      const from = (value && typeof value === "object" ? value : {}) as Partial<RoutineMadeFrom>;
      if (!from.by || !(["person", "bot", "package", "backup", "template"] as const).includes(from.by)) return undefined;
      const text = (item: unknown, max: number) => (typeof item === "string" ? item.trim().slice(0, max) : "") || undefined;
      const threadId = text(from.threadId, 200), name = text(from.name, 200);
      return { by: from.by, ...(threadId ? { threadId } : {}), ...(name ? { name } : {}) };
    },
    line: null, flat: "madeFrom", tool: null, covered: false, setBy: "hattera", travels: false, leftOut: "not set", empty: "not set", unknown: "not set",
  },
};

/** What an app start watches, without its name or how often it is looked for:
 * two starts with the same key see the same events. */
export const startKey = ({ app, connection, start, settings }: AppStart): string =>
  canonical([app, connection ?? null, start, settings ?? {}]);

export const appStarts = (version: Pick<RoutineVersion, "when">): AppStart[] =>
  version.when.filter((start): start is AppStart => start.kind === "app");
export const timeOf = (version: Pick<RoutineVersion, "when">): RoutineSchedule | undefined =>
  version.when.find((start) => start.kind === "time")?.schedule;

export const readsOf = (version: Pick<RoutineVersion, "do">): ExtraRead[] => version.do.flatMap(({ reads }) => reads ?? []);

/** Text from outside reaches its runs, by what starts them or by what Hattera
 * reads for them, so every one of them is confined (server/outside-text.ts),
 * those by the clock too. Worked out from what the routine is, so that no
 * form, tool or file can say otherwise. */
export const isConfined = (version: Pick<RoutineVersion, "when" | "do">): boolean => appStarts(version).length > 0 || readsOf(version).length > 0;
/** The same of a routine in the flat shape. */
export const holdsOutside = (flat: { starts?: readonly unknown[] | null; reads?: readonly unknown[] | null }): boolean =>
  Boolean(flat.starts?.length || flat.reads?.length);

export const ROUTINE_FIELD_NAMES = Object.keys(ROUTINE_FIELDS) as RoutineField[];

/** The value of one field; undefined when it is not set. */
export function fieldOf<F extends RoutineField>(version: RoutineVersion, field: F): FieldValue<F> | undefined {
  const [part, key] = field.split(".") as [keyof RoutineVersion, string | undefined];
  const value = version[part];
  return (key === undefined ? value : (value as unknown as Record<string, unknown>)[key]) as FieldValue<F> | undefined;
}

type Given = Partial<Record<RoutineField, unknown>>;

/** A version in the shape it is kept in, or the flat one of requests, files
 * for sharing and earlier versions: there one schedule and one text stood for
 * `when` and `do`, and `target` said whether a room was meant. Starts in an
 * app stand beside the schedule, in `starts`. */
function given(raw: unknown): { fields: Given; room: boolean | null; unknown: string[] } {
  const value = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  if ("when" in value || "who" in value || "do" in value) {
    const fields = Object.fromEntries(ROUTINE_FIELD_NAMES.map((field) => {
      const [part, key] = field.split(".") as [string, string | undefined];
      const outer = value[part];
      return [field, key === undefined ? outer : (outer && typeof outer === "object" ? (outer as Record<string, unknown>)[key] : undefined)];
    })) as Given;
    const known = new Set<string>(ROUTINE_FIELD_NAMES);
    const parts = new Set(ROUTINE_FIELD_NAMES.flatMap((field) => field.includes(".") ? [field.split(".")[0]!] : []));
    const unknown = Object.entries(value).flatMap(([key, item]) => !parts.has(key) ? (known.has(key) ? [] : [key])
      : Object.keys(item && typeof item === "object" ? item : {}).map((inner) => `${key}.${inner}`).filter((path) => !known.has(path)));
    return { fields, room: null, unknown };
  }
  const fields = Object.fromEntries(ROUTINE_FIELD_NAMES.map((field) => [field, value[ROUTINE_FIELDS[field].flat]])) as Given;
  fields.do = value.prompt == null ? undefined : [{ text: value.prompt, ...(value.reads == null ? {} : { reads: value.reads }) }];
  const starts = value.starts == null ? [] : Array.isArray(value.starts) ? value.starts : [value.starts];
  fields.when = value.schedule == null && !starts.length ? undefined
    : [...(value.schedule == null ? [] : [{ kind: "time", schedule: value.schedule }]), ...starts];
  const target = value.target ?? "bot";
  if (target === "bot") fields["who.groupId"] = undefined;
  return { fields, room: target === "bot" ? false : target === "room-goal" ? true : null, unknown: [] };
}

const fromApp = (version: Given): boolean => version.when !== undefined && appStarts(version as Pick<RoutineVersion, "when">).length > 0;
const reads = (version: Given): ExtraRead[] => version.do === undefined ? [] : readsOf(version as Pick<RoutineVersion, "do">);
const confined = (version: Given): boolean => fromApp(version) || reads(version).length > 0;

/** What cannot go together, told at the field that has to give way. */
const conditionsOf = (version: Given): RoutineCondition[] => (version.onlyIf as RoutineCondition[] | undefined) ?? [];
const TOGETHER: readonly { field: RoutineField; code: RoutineProblemCode; message: string; clash(version: Given): boolean }[] = [
  { field: "more.runOn", code: "not-for-room", message: "Room goals can only run on this computer", clash: (v) => Boolean(v["who.groupId"]) && v["more.runOn"] === "cloud" },
  { field: "more.attachments", code: "not-for-room", message: "Room goals do not support attachments yet", clash: (v) => Boolean(v["who.groupId"] && v["more.attachments"]) },
  { field: "more.attachments", code: "not-in-cloud", message: "Attachments can only run on this computer until cloud file staging is available", clash: (v) => v["more.runOn"] === "cloud" && Boolean(v["more.attachments"]) },
  { field: "after.continuity", code: "not-for-room", message: "Room goals do not carry continuity yet", clash: (v) => Boolean(v["who.groupId"] && v["after.continuity"]) },
  { field: "after.resultsThreadId", code: "not-for-room", message: "Results threads are only available for bot routines", clash: (v) => Boolean(v["who.groupId"] && v["after.resultsThreadId"]) },
  // A run that text from outside reaches is confined, on this computer, and
  // so is what it leaves behind.
  { field: "when", code: "not-for-room", message: "Only a bot's routine can start from an app, not yet a room's", clash: (v) => Boolean(v["who.groupId"]) && fromApp(v) },
  { field: "do", code: "not-for-room", message: "Only a bot's routine can get something from an app, not yet a room's", clash: (v) => Boolean(v["who.groupId"]) && reads(v).length > 0 },
  { field: "do", code: "invalid", message: "This routine starts only at a time, so there is nothing that happened to take a value from", clash: (v) => v.when !== undefined && !fromApp(v) && reads(v).some(usesFields) },
  { field: "more.runOn", code: "not-from-app", message: "A routine that starts from an app, or gets something from one, runs on this computer", clash: (v) => confined(v) && v["more.runOn"] === "cloud" },
  { field: "more.attachments", code: "not-from-app", message: "A routine that starts from an app, or gets something from one, cannot open files, so it takes no attachments", clash: (v) => confined(v) && Boolean(v["more.attachments"]) },
  { field: "after.continuity", code: "not-from-app", message: "A routine that starts from an app, or gets something from one, does not get its last report", clash: (v) => confined(v) && Boolean(v["after.continuity"]) },
  { field: "after.resultsThreadId", code: "not-from-app", message: "The reports of a routine that starts from an app, or gets something from one, have a conversation of their own", clash: (v) => confined(v) && Boolean(v["after.resultsThreadId"]) },
  { field: "onlyIf", code: "invalid", message: "A condition is about what happened in an app, and this routine starts only at a time", clash: (v) => Boolean(v.onlyIf) && v.when !== undefined && !fromApp(v) },
  { field: "onlyIf", code: "invalid", message: "Say for each condition which start it is for, since a time has no fields",
    clash: (v) => fromApp(v) && timeOf(v as Pick<RoutineVersion, "when">) !== undefined && conditionsOf(v).some(({ start }) => start === undefined) },
  { field: "onlyIf", code: "invalid", message: "A condition is for a start this routine does not have",
    clash: (v) => fromApp(v) && conditionsOf(v).some(({ start }) => start !== undefined && !appStarts(v as Pick<RoutineVersion, "when">).some(({ id }) => id === start)) },
];

export type RoutineRead = { ok: true; version: RoutineVersion } | { ok: false; problems: RoutineProblem[] };

/** Reads a version from anything, or says what is wrong with it.
 *
 * `saved` is for a file of Hattera's own: a value there that can no longer be
 * read is left out where the field may be left out, so that one damaged
 * detail does not take the whole routine away. What is new is refused. */
export function readRoutineVersion(raw: unknown, options: { now: number; saved?: boolean }): RoutineRead {
  const { fields, room, unknown } = given(raw);
  // A newer Hattera may have saved a condition here. Without it the routine
  // would run when it should not, so it is not read at all.
  const problems: RoutineProblem[] = unknown.map((name) => ({ field: "other", code: "unknown", message: `This Hattera does not know "${name}"` }));
  const read: Given = {};
  const mayGo = (field: RoutineField) => options.saved === true && ROUTINE_FIELDS[field].leftOut !== "refused" && !ROUTINE_FIELDS[field].guards;
  for (const field of ROUTINE_FIELD_NAMES) {
    try {
      read[field] = ROUTINE_FIELDS[field].read(fields[field], options.now);
    } catch (error) {
      if (!(error instanceof FieldProblem)) throw error;
      if (mayGo(field)) read[field] = ROUTINE_FIELDS[field].read(undefined, options.now);
      else problems.push({ field, code: error.code, message: error.message });
    }
  }
  if (room === true && !read["who.groupId"]) problems.push({ field: "who.groupId", code: "missing", message: "Choose a room for this goal" });
  if (room === null && raw && typeof raw === "object" && "target" in raw) problems.push({ field: "who.groupId", code: "invalid", message: "Choose a valid routine target" });
  for (const { field, code, message, clash } of TOGETHER) {
    if (!clash(read)) continue;
    if (mayGo(field)) read[field] = ROUTINE_FIELDS[field].read(undefined, options.now);
    else problems.push({ field, code, message });
  }
  if (problems.length) {
    const order = (problem: RoutineProblem) => problem.field === "other" ? -1 : ROUTINE_FIELD_NAMES.indexOf(problem.field);
    return { ok: false, problems: problems.sort((a, b) => order(a) - order(b)) };
  }
  const version: Record<string, unknown> = {};
  for (const field of ROUTINE_FIELD_NAMES) {
    const [part, key] = field.split(".") as [string, string | undefined];
    if (key !== undefined) version[part] ??= {};
    if (read[field] === undefined) continue;
    if (key === undefined) version[part] = read[field];
    else (version[part] as Record<string, unknown>)[key] = read[field];
  }
  return { ok: true, version: version as unknown as RoutineVersion };
}

/** A version in the flat shape, as requests, packages, backups and templates
 * write it. What is not set is left out. */
export interface FlatRoutine {
  name: string;
  prompt: string;
  target: "bot" | "room-goal";
  botId: string;
  groupId?: string;
  level?: Level;
  runOn: RoutineRunOn;
  /** Its time, if it has one. */
  schedule?: RoutineSchedule;
  starts?: AppStart[];
  /** What Hattera reads from an app before a run. */
  reads?: ExtraRead[];
  onlyIf?: RoutineCondition[];
  perHour?: number;
  perDay?: number;
  durationMinutes: number;
  timeoutMinutes?: number;
  attachments?: RoutineContextAttachment[];
  continuity?: true;
  overlap?: "queue";
  resultsThreadId?: string;
}
export function flatRoutine(version: RoutineVersion): FlatRoutine {
  const flat: Record<string, unknown> = { target: version.who.groupId ? "room-goal" : "bot" };
  for (const field of ROUTINE_FIELD_NAMES) {
    if (ROUTINE_FIELDS[field].setBy === "hattera") continue;
    const value = field === "do" ? version.do[0]!.text : field === "when" ? timeOf(version) : fieldOf(version, field);
    if (value !== undefined) flat[ROUTINE_FIELDS[field].flat] = structuredClone(value);
  }
  if (appStarts(version).length) flat.starts = structuredClone(appStarts(version));
  if (readsOf(version).length) flat.reads = structuredClone(readsOf(version));
  return flat as unknown as FlatRoutine;
}

/** What a routine is, without who does it: the bots and rooms of another
 * Hattera have their own ids, and so has every connection to an app. Threads
 * and files stay, they exist only here. */
export type TravellingRoutine = Omit<FlatRoutine, "resultsThreadId" | "attachments" | "target" | "botId" | "groupId">;
/** The part of a flat routine that goes along in a package, a backup or a
 * template: every one of them takes its fields from here. */
export function travellingRoutine(routine: Omit<FlatRoutine, "continuity" | "overlap"> & { continuity?: boolean; overlap?: "skip" | "queue" }): TravellingRoutine {
  const source = routine as unknown as Record<string, unknown>;
  const { starts, reads } = routine;
  return Object.fromEntries([...ROUTINE_FIELD_NAMES
    .filter((field) => ROUTINE_FIELDS[field].travels && field !== "who.botId" && field !== "who.groupId")
    .map((field) => [ROUTINE_FIELDS[field].flat, source[ROUTINE_FIELDS[field].flat]] as const),
    ["starts", starts?.map(({ connection: _here, ...start }) => start)] as const,
    ["reads", reads?.map(({ connection: _here, ...read }) => read)] as const]
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, structuredClone(value)])) as unknown as TravellingRoutine;
}

/** The fields in which two versions differ, of those a person decides. */
export function changedFields(before: RoutineVersion, after: RoutineVersion): RoutineField[] {
  return ROUTINE_FIELD_NAMES.filter((field) => ROUTINE_FIELDS[field].setBy === "person" &&
    canonical(fieldOf(before, field)) !== canonical(fieldOf(after, field)));
}

/** One text for one value, however its keys are ordered. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item) ?? "null";
}
