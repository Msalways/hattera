/** "Also get": what Hattera itself reads from an app before a run starts, so
 * that the run has it without having the app.
 *
 * What is read is fixed in the routine. An argument is written there, or is a
 * field of what happened that names one thing in the app (a number, an id).
 * Text that someone could have written freely is never an argument. */
import type { EventValue } from "./routine-conditions.ts";
import type { OfferedSetting } from "./routine-starts.ts";

export type ReadArgument = { field: string } | { value: string | number | boolean };
export interface ExtraRead {
  app: string;
  /** Whose connection, as its source names it. A package leaves it out. */
  connection?: string;
  /** What is read, by the source's own name for it. */
  read: string;
  args?: Record<string, ReadArgument>;
}
export const MAX_READS = 3;
/** How much of one read a run gets. */
export const READ_CHARS = 40_000;

/** One thing an app lets Hattera read. Only what changes nothing there. */
export interface OfferedRead {
  app: string;
  appName: string;
  connection: string;
  account?: string;
  read: string;
  /** What it gives: "the changed files". */
  words: string;
  /** What it is made of, to say how many there were: "files". */
  items: string;
  settings: OfferedSetting[];
}

/** What of a read did not fit. Hattera says it above the report. */
export interface ReadCut {
  what: string;
  items: string;
  read: number;
  of: number;
  /** The app had more than `of`, and did not say how many. */
  more?: true;
  /** Nothing that happened started this run, so there was nothing to ask about. */
  notAsked?: true;
}

const NAME_CHARS = 200, VALUE_CHARS = 2_000, MAX_ARGS = 30;

function name(value: unknown, message: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > NAME_CHARS || /\p{Cc}/u.test(text)) throw new Error(message);
  return text;
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function readArgument(key: string, raw: unknown): ReadArgument {
  const wrong = `The setting "${key}" of what to get cannot be read`;
  if (!record(raw) || Object.keys(raw).length !== 1) throw new Error(wrong);
  if ("field" in raw) return { field: name(raw.field, wrong) };
  const { value } = raw;
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length <= VALUE_CHARS && !value.includes("\0"))) return { value };
  throw new Error(wrong);
}

/** One read in its normal form, or an error that says what is wrong. */
export function readExtraRead(raw: unknown): ExtraRead {
  const given = record(raw) ? raw : {};
  const unknown = Object.keys(given).find((key) => !["app", "connection", "read", "args"].includes(key));
  if (unknown !== undefined) throw new Error(`This Hattera does not know "${unknown}" in what to get`);
  const args = given.args ?? {};
  if (!record(args) || Object.keys(args).length > MAX_ARGS) throw new Error("The settings of what to get cannot be read");
  const read = Object.entries(args).filter(([, value]) => value != null).map(([key, value]) => [name(key, "The settings of what to get cannot be read"), readArgument(key, value)] as const);
  return {
    app: name(given.app, "Choose the app to get something from"),
    ...(given.connection == null ? {} : { connection: name(given.connection, "Choose the connection to get something from") }),
    read: name(given.read, "Choose what to get"),
    ...(read.length ? { args: Object.fromEntries(read) } : {}),
  };
}

/** The one line that says so, for a bot and for the report of a run. */
export const cutWords = ({ what, items, read, of, more, notAsked }: ReadCut): string => notAsked
  ? `not asked for: ${what}, since nothing that happened in an app started this run`
  : `cut: ${read} of ${more ? "more than " : ""}${of} ${items} (${what})`;

export const usesFields = ({ args = {} }: ExtraRead): boolean => Object.values(args).some((arg) => "field" in arg);

/** The value of a field as an argument, or undefined when it does not look
 * like the name of one thing. The app says which fields are identifiers; a
 * value with room for a sentence is refused all the same. */
export function identifierValue(value: EventValue | undefined): string | number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  return typeof value === "string" && /^[\p{L}\p{N}_.:/@#=+~<>$!-]{1,200}$/u.test(value) ? value : undefined;
}
