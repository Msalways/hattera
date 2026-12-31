/** A start in an app: something new there, such as a mail or a pull request.
 *
 * What can start a routine, with its settings and fields, is told by whatever
 * watches the app (server/routine-events/source.ts). Kept with the routine is
 * only which start it is and how it is set. */
import type { EventFieldKind } from "./routine-conditions.ts";

export type StartSetting = string | number | boolean | string[];
export type AppStart = {
  kind: "app";
  /** Its name within the routine, for a condition that is only for it. */
  id: string;
  /** The app, by the name that means the same on every computer. */
  app: string;
  /** The person's own connection to that app. Without it, as after an import,
   * the routine cannot be turned on. */
  connection?: string;
  /** Which of the app's starts. */
  start: string;
  settings?: Record<string, StartSetting>;
  /** How often to look, where it has to be looked for. Without it, every LOOK_MINUTES.usual. */
  everyMinutes?: number;
};

export const LOOK_MINUTES = { usual: 5, min: 5, max: 1_440 } as const;
/** How many events may start one routine, unless it says otherwise. */
export const START_LIMITS = { perHour: 10, perDay: 50, max: 1_000 } as const;
/** An event older than this is listed and starts nothing. */
export const EVENT_MAX_AGE_MS = 12 * 60 * 60_000;

/** Why an app cannot be watched. `busy`: it asks for fewer questions.
 * `error`: it answered that this failed, which may pass.
 * `changed`: its answer is not what it was, so nothing can be read from it.
 * `gone`: the connection or what was watched is not there any more.
 * `unavailable`: nothing here can watch this app.
 * `no-store`: Hattera cannot use the file in which it keeps what it saw. */
export const WATCH_TROUBLES = ["signed-out", "refused", "busy", "unreachable", "error", "changed", "gone", "unavailable", "no-store"] as const;
export type WatchTrouble = typeof WATCH_TROUBLES[number];
/** What is wrong with that file, when it is one of these: the disk is `full`,
 * the file is `damaged`, or a `newer` Hattera made it. */
export type StoreTrouble = "full" | "damaged" | "newer";

/** One start an app offers, as its source describes it. */
export interface OfferedStart {
  app: string;
  /** The app's own name, for the screen. */
  appName: string;
  connection: string;
  /** Whose connection it is, as the app names it, to tell two apart. */
  account?: string;
  start: string;
  /** What happens, as a sentence without its subject: "a pull request is opened". */
  words: string;
  settings: OfferedSetting[];
  fields: OfferedField[];
  /** It has to be looked for. Otherwise its events arrive by themselves. */
  looks: boolean;
}
export interface OfferedSetting {
  key: string;
  words: string;
  kind: "text" | "number" | "yes-no" | "words";
  required: boolean;
  choices?: { value: string; words: string }[];
}
export interface OfferedField {
  key: string;
  words: string;
  kind: EventFieldKind;
  /** It names one thing in the app, and nobody can write free text in it. */
  identifier?: true;
}

const NAME_CHARS = 200, SETTING_CHARS = 2_000, MAX_SETTINGS = 30, MAX_LIST = 100;
const START_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function name(value: unknown, message: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > NAME_CHARS || /\p{Cc}/u.test(text)) throw new Error(message);
  return text;
}

export function readSetting(key: string, value: unknown): StartSetting {
  const short = (item: unknown): item is string => typeof item === "string" && item.length <= SETTING_CHARS && !item.includes("\0");
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || short(value)) return value;
  if (Array.isArray(value) && value.length <= MAX_LIST && value.every(short)) return [...value];
  throw new Error(`The setting "${key}" cannot be read`);
}

/** One start in its normal form, or an error that says what is wrong. `at`:
 * where it stands, for a start without a name. */
export function readAppStart(raw: Record<string, unknown>, at: number): AppStart {
  const unknown = Object.keys(raw).find((key) => !["kind", "id", "app", "connection", "start", "settings", "everyMinutes"].includes(key));
  if (unknown !== undefined) throw new Error(`This Hattera does not know "${unknown}" in a start`);
  const id = raw.id == null ? `start-${at + 1}` : typeof raw.id === "string" ? raw.id : "";
  if (!START_ID.test(id)) throw new Error("A start of this routine has no usable name");
  const given = raw.settings ?? {};
  if (typeof given !== "object" || Array.isArray(given) || Object.keys(given).length > MAX_SETTINGS) throw new Error("The settings of this start cannot be read");
  const settings = Object.fromEntries(Object.entries(given).filter(([, value]) => value != null)
    .map(([key, value]) => [name(key, "The settings of this start cannot be read"), readSetting(key, value)]));
  const { everyMinutes } = raw;
  if (everyMinutes != null && !(typeof everyMinutes === "number" && Number.isInteger(everyMinutes) && everyMinutes >= LOOK_MINUTES.min && everyMinutes <= LOOK_MINUTES.max)) {
    throw new Error(`Look every ${LOOK_MINUTES.min} to ${LOOK_MINUTES.max} minutes`);
  }
  return {
    kind: "app", id,
    app: name(raw.app, "Choose an app for this start"),
    ...(raw.connection == null ? {} : { connection: name(raw.connection, "Choose a connection for this start") }),
    start: name(raw.start, "Choose what has to happen in the app"),
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(everyMinutes == null || everyMinutes === LOOK_MINUTES.usual ? {} : { everyMinutes: everyMinutes as number }),
  };
}

/** What became of an event. `before`: it was there before the routine went
 * on. `filtered`: a condition did not hold. `late`: too old when it could have
 * started. `own`: the account's own doing. `stopped`: the routine went off
 * while it waited. `gone`: what it was about was moved or called off. */
export const EVENT_OUTCOMES = ["waiting", "started", "filtered", "late", "before", "own", "stopped", "gone", "unreadable"] as const;
export type RoutineEventOutcome = typeof EVENT_OUTCOMES[number];
/** An event as the list of a routine shows it. */
export interface RoutineEventRow {
  id: string;
  at: number;
  savedAt: number;
  outcome: RoutineEventOutcome;
  /** What it is called there, as plain text. Forgotten with what it said. */
  name?: string;
  /** For `filtered`: the field of the condition that did not hold. */
  reason?: string;
  runId?: string;
}
