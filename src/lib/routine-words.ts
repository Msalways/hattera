// What the form, the list and the details say about a routine, in one place,
// so that the same routine never reads two ways.
import { LEVEL_NAMES } from "@/components/model-groups/level-names";
import type { LocaleKey } from "@/locales";
import type { Bot, Group } from "@/state/store";
import type { ExtraRead, OfferedRead, ReadCut } from "../../shared/routine-reads";
import { appStarts, changedFields, isConfined, readsOf, ROUTINE_FIELDS, timeOf, type RoutineLine, type RoutineVersion } from "../../shared/routine-version";
import type { Comparison, ConditionValue, EventFieldKind, RoutineCondition } from "../../shared/routine-conditions";
import { START_LIMITS, type AppStart, type OfferedStart, type StoreTrouble, type WatchTrouble } from "../../shared/routine-starts";
import type { Level } from "../../shared/routing";
import { activeLocale, t } from "./i18n";
import { routineDateTime } from "./routine-display";
import type { Routine } from "./routines";
import { durationLabel, scheduleLabel } from "./schedule-label";

export const LINE_NAMES: Record<RoutineLine, LocaleKey> = {
  name: "routines.line.name", when: "routines.line.when", onlyIf: "routines.line.onlyIf", who: "routines.line.who",
  do: "routines.line.do", after: "routines.line.then", more: "routines.line.more",
};
const LINES = Object.keys(LINE_NAMES) as RoutineLine[];

export type RoutineState = "on" | "off" | "missing" | "hold" | "blind" | "finished";

/** The one state a routine has. What is missing comes first: nothing else can
 * be done about it before. */
export function routineState(routine: Routine): RoutineState {
  const { schedule, starts } = routine;
  if (!starts?.length && schedule?.type === "once" && routine.nextRunAt == null && schedule.at <= Date.now()) return "finished";
  if (routine.missing?.length) return "missing";
  if (!routine.enabled) return "off";
  // Its app cannot be watched: that must never look like nothing happening.
  return routine.hold || routine.botArchived ? "hold" : routine.notWatching ? "blind" : "on";
}
export const STATE_NAMES: Record<RoutineState, LocaleKey> = {
  on: "routines.state.on", off: "routines.state.off", missing: "routines.state.missing", hold: "routines.state.hold", blind: "routines.state.blind", finished: "routines.state.finished",
};

const WATCH_WORDS: Record<WatchTrouble, LocaleKey> = {
  "signed-out": "routines.watch.signedOut", refused: "routines.watch.refused", busy: "routines.watch.busy", unreachable: "routines.watch.unreachable", error: "routines.watch.error",
  changed: "routines.watch.changed", gone: "routines.watch.gone", unavailable: "routines.watch.unavailable", "no-store": "routines.watch.noStore",
};

const STORE_WORDS: Record<StoreTrouble, LocaleKey> = { full: "routines.watch.storeFull", damaged: "routines.watch.storeDamaged", newer: "routines.watch.storeNewer" };

export const watchTrouble = ({ why, app, file }: { why: WatchTrouble; app: string; file?: StoreTrouble }): string =>
  t(why === "no-store" && file ? STORE_WORDS[file] : WATCH_WORDS[why], { app });

/** Why it does not run, and what ends that. Empty when nothing is wrong. */
export function routineTrouble(routine: Routine): string {
  const state = routineState(routine);
  if (state === "missing") return t(routine.missing?.includes("who.groupId") ? "routines.missing.room" : "routines.missing.bot");
  if (state === "hold" && routine.botArchived) return t("routines.hold.archived");
  if (state === "blind") {
    return t("routines.notWatching", { time: routineDateTime(routine.notWatching!.since), why: watchTrouble(routine.notWatching!) });
  }
  if (state === "off" && routine.wentOff) return t("routines.wentOff", { why: watchTrouble(routine.wentOff) });
  if (state !== "hold" || !routine.hold) return "";
  const level = routine.level ? t(LEVEL_NAMES[routine.level]) : "";
  switch (routine.hold.reason) {
    case "changed": {
      const lines = new Set((routine.hold.fields ?? []).map((field) => ROUTINE_FIELDS[field].line ?? "more"));
      return t("routines.hold.changed", { lines: LINES.filter((line) => lines.has(line)).map((line) => t(LINE_NAMES[line])).join(", ") });
    }
    case "needs-yes": return t("routines.hold.needsYes", { level });
    case "no-model": return t("routines.hold.noModel", { level });
    case "levels-off": return t("routines.hold.levelsOff", { level });
  }
}

/** Where it comes from, unless the person made it here. */
export function madeWords({ madeFrom }: Routine): string {
  switch (madeFrom?.by) {
    case undefined: case "person": return "";
    case "bot": return t("routines.from.bot");
    case "template": return t("routines.from.template");
    case "backup": return t("routines.from.backup");
    case "package": return madeFrom.name ? t("routines.from.package", { name: madeFrom.name }) : t("routines.from.somePackage");
  }
}

/** Who turned it on. Empty for one that is off. */
export function turnedOnWords(routine: Routine): string {
  if (!routine.enabled || !routine.switchedOn) return "";
  const date = routineDateTime(routine.switchedOn.at);
  return routine.switchedOn.by === "before" ? t("routines.onBy.before") : t(routine.switchedOn.by === "person" ? "routines.onBy.person" : "routines.onBy.bot", { date });
}

export interface Names {
  bots: readonly Pick<Bot, "id" | "name" | "tasks">[];
  groups: readonly Pick<Group, "id" | "name">[];
}

export function whoWords({ botId, groupId, level }: { botId: string; groupId?: string | null; level?: Level | null }, names: Names): string {
  const bot = names.bots.find((candidate) => candidate.id === botId);
  const room = groupId ? names.groups.find((candidate) => candidate.id === groupId)?.name : undefined;
  const name = bot && (bot.name || t("routines.who.bot"));
  const who = groupId == null ? name : room && (name ? t("routines.who.roomLed", { room, name }) : room);
  // A bot that is being made has no name yet.
  if (who === undefined) return t("routines.who.nobody");
  return level ? t("routines.who.atLevel", { who, level: t(LEVEL_NAMES[level]) }) : who;
}

/** What starts it: its time, and each app it waits for. */
export const whenWords = ({ schedule, starts = [] }: Pick<Routine, "schedule" | "starts">): string => [
  ...(schedule ? [scheduleLabel(schedule)] : []),
  ...starts.map(({ app }) => t("routines.when.app", { app })),
].join(", ");

/** One start in an app: what has to happen there, once the app has said it. */
export function startWords(start: AppStart, offers: readonly OfferedStart[]): string {
  const offer = offers.find(({ app, connection, start: what }) => app === start.app && connection === start.connection && what === start.start);
  return offer ? t("routines.start.words", { app: offer.appName, what: offer.words }) : start.app ? t("routines.when.app", { app: start.app }) : t("routines.start.choose");
}

/** Something Hattera gets from an app, in the app's own words where they are known. */
export function readWords({ app, connection, read }: Pick<ExtraRead, "app" | "connection" | "read">, offers: readonly OfferedRead[] = []): string {
  const offer = offers.find((one) => one.app === app && one.connection === connection && one.read === read);
  return offer ? t("routines.start.words", { app: offer.appName, what: offer.words }) : app ? t("routines.start.words", { app, what: read }) : t("routines.get.choose");
}
/** What it does, and what it gets for that. */
export const doWords = ({ text, reads }: { text: string; reads: readonly ExtraRead[] }, offers: readonly OfferedRead[] = []): string =>
  [text.trim(), ...reads.map((read) => t("routines.get.also", { what: readWords(read, offers) }))].filter(Boolean).join("\n");

/** What a run did not get whole. */
export const cutLine = ({ what, items, read, of, more, notAsked }: ReadCut): string => notAsked ? t("routines.get.notAsked", { what })
  : t(more ? "routines.get.cutMore" : "routines.get.cut", { what, items, read, of });

/** In the order the form offers them. */
export const COMPARISON_NAMES: Record<Comparison, LocaleKey> = {
  is: "routines.if.is", "is-not": "routines.if.isNot", contains: "routines.if.contains", "does-not-contain": "routines.if.containsNot", "starts-with": "routines.if.startsWith",
  "more-than": "routines.if.moreThan", "less-than": "routines.if.lessThan", includes: "routines.if.includes", "does-not-include": "routines.if.includesNot",
  "includes-outside": "routines.if.outside", "is-empty": "routines.if.empty", "is-not-empty": "routines.if.notEmpty",
};
export const compareName = (kind: EventFieldKind, compare: Comparison): string =>
  t(kind === "time" && compare === "more-than" ? "routines.if.after" : kind === "time" && compare === "less-than" ? "routines.if.before" : COMPARISON_NAMES[compare]);
export const valueWords = (kind: EventFieldKind, value: ConditionValue): string =>
  typeof value === "boolean" ? t(value ? "routines.if.yes" : "routines.if.no") : kind === "time" ? routineDateTime(Number(value)) : String(value);

/** Several values in one condition: any of them is enough. */
const anyOf = (values: string[]): string => new Intl.ListFormat(activeLocale(), { type: "disjunction" }).format(values);

/** A condition in a line. The field has the app's own word for it where that is known. */
export function conditionWords({ field, kind, compare, values = [], start }: RoutineCondition, { starts, offers }: { starts: readonly AppStart[]; offers: readonly OfferedStart[] } = { starts: [], offers: [] }): string {
  const offered = starts.filter(({ id }) => start === undefined || id === start)
    .flatMap((one) => offers.find((offer) => offer.app === one.app && offer.connection === one.connection && offer.start === one.start)?.fields ?? []);
  const name = offered.find((one) => one.key === field && one.kind === kind)?.words ?? field;
  return (values.length
    ? t("routines.if.words", { field: name, compare: compareName(kind, compare), values: anyOf(values.map((value) => valueWords(kind, value))) })
    : t("routines.if.wordsAlone", { field: name, compare: compareName(kind, compare) })).trim();
}

export function thenWords(after: Omit<RoutineVersion["after"], "resultsThreadId"> & { resultsThreadId?: string | null }, who: { botId: string; groupId?: string | null }, names: Names, own = false, fromApp = own): string {
  const bot = names.bots.find((candidate) => candidate.id === who.botId);
  const thread = after.resultsThreadId ? bot?.tasks?.find((task) => task.threadId === after.resultsThreadId)?.title : undefined;
  const where = own ? t("routines.then.own") : who.groupId != null ? t("routines.then.room", { room: names.groups.find((group) => group.id === who.groupId)?.name ?? "" })
    : !after.resultsThreadId ? bot?.name ? t("routines.then.main", { name: bot.name }) : t("routines.then.mainOption")
      : thread ? t("routines.then.thread", { thread }) : t("routines.then.gone");
  return [where,
    ...(fromApp ? [t("routines.then.anHour", { count: after.perHour ?? START_LIMITS.perHour })] : []),
    ...(fromApp && after.perDay ? [t("routines.then.aDay", { count: after.perDay })] : []),
    ...(after.continuity ? [t("routines.then.remembers")] : []),
    ...(after.overlap === "queue" ? [t("routines.then.queues")] : []),
    ...(after.timeoutMinutes ? [t("routines.then.limit", { time: durationLabel(after.timeoutMinutes) })] : []),
  ].join(", ");
}

export const moreWords = ({ runOn, attachments = [] }: { runOn: string; attachments?: readonly unknown[] }): string => [
  t(runOn === "cloud" ? "routines.more.cloud" : "routines.more.usual"),
  ...(attachments.length ? [t(attachments.length === 1 ? "routines.more.oneFile" : "routines.more.files", { count: attachments.length })] : []),
].join(", ");

/** One line of a version, as the closed form shows it. */
export function lineWords(version: RoutineVersion, line: RoutineLine, names: Names): string {
  switch (line) {
    case "name": return version.name;
    case "when": return whenWords({ schedule: timeOf(version), starts: appStarts(version) });
    case "onlyIf": return version.onlyIf?.map((condition) => conditionWords(condition)).join("; ") ?? "";
    case "who": return whoWords(version.who, names);
    case "do": return doWords({ text: version.do[0]!.text, reads: readsOf(version) });
    case "after": return thenWords(version.after, version.who, names, isConfined(version), appStarts(version).length > 0);
    case "more": return moreWords(version.more);
  }
}

/** The lines in which two versions differ, in the order of the form. */
export function changedLines(before: RoutineVersion, after: RoutineVersion): RoutineLine[] {
  const changed = new Set(changedFields(before, after).map((field) => ROUTINE_FIELDS[field].line));
  return LINES.filter((line) => changed.has(line));
}
