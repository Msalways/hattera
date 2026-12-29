/** "Only if": what must be true of an event before it starts a routine.
 *
 * A condition is one field, one comparison and the values it is held against.
 * Which comparisons there are depends on the kind of field. There are no
 * patterns and no "or": several values in one condition mean that any of them
 * is enough, and for the comparisons that say "not", that none of them is there.
 *
 * What cannot be compared never counts as true: a field the event does not
 * have, a value of another kind and a comparison nobody here knows all keep
 * the routine from starting, and are told apart from a plain "no".
 *
 * The table of comparisons is adapted from Activepieces (MIT),
 * third_party/activepieces/LICENSE. */

export const EVENT_FIELD_KINDS = ["text", "number", "time", "yes-no", "words", "people"] as const;
export type EventFieldKind = typeof EVENT_FIELD_KINDS[number];

/** `time` is a number of milliseconds, `words` and `people` are lists, and
 * null is a field that is there and empty. */
export type EventValue = string | number | boolean | string[] | null;
export type EventFields = Record<string, EventValue>;

export const COMPARISONS = {
  text: ["is", "is-not", "contains", "does-not-contain", "starts-with", "is-empty", "is-not-empty"],
  number: ["is", "more-than", "less-than"],
  time: ["is", "more-than", "less-than"],
  "yes-no": ["is"],
  words: ["includes", "does-not-include", "is-empty", "is-not-empty"],
  people: ["includes", "does-not-include", "includes-outside", "is-empty", "is-not-empty"],
} as const satisfies Record<EventFieldKind, readonly string[]>;
export type Comparison = typeof COMPARISONS[EventFieldKind][number];

export type ConditionValue = string | number | boolean;
export type RoutineCondition = {
  field: string;
  kind: EventFieldKind;
  compare: Comparison;
  /** Absent for "is empty" and "is not empty", which need none. */
  values?: ConditionValue[];
  /** The start it is for, by its id. Without it, it holds for every start. */
  start?: string;
};

export const MAX_CONDITIONS = 10;
export const MAX_CONDITION_VALUES = 20;
const VALUE_CHARS = 500;
const NAME_CHARS = 200;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}$/;
const MINUTE = 60_000;

const plain = (text: string) => text.normalize("NFKC").trim().toLowerCase();
export const needsValues = (compare: Comparison) => compare !== "is-empty" && compare !== "is-not-empty";

function timeOf(value: unknown): number | undefined {
  const at = typeof value === "number" ? value : typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value.trim()) ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** A value of an event in the one form it is kept in. Undefined: it is not of
 * that kind, so nothing can be said about it. */
export function readEventValue(kind: EventFieldKind, value: unknown): EventValue | undefined {
  if (value === null) return kind === "words" || kind === "people" ? [] : null;
  switch (kind) {
    case "text": return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
    case "number": {
      const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      return Number.isFinite(number) ? number : undefined;
    }
    case "time": return timeOf(value);
    case "yes-no": return typeof value === "boolean" ? value : undefined;
    case "words":
    case "people": {
      const list = Array.isArray(value) ? value : [value];
      return list.every((item) => typeof item === "string") ? list.filter((item) => item.trim()) : undefined;
    }
    default: return undefined;
  }
}

/** Who an entry such as `Ada <ada@example.com>` names. Only what stands in
 * the brackets, or alone, is an address: a name can say anything. */
function person(entry: string): { address?: string; name: string } {
  const text = plain(entry);
  const inBrackets = /<([^<>]*)>\s*$/.exec(text);
  const address = (inBrackets ? inBrackets[1]! : text).trim();
  const name = (inBrackets ? text.slice(0, inBrackets.index) : text).trim().replace(/^"(.*)"$/, "$1");
  return /^[^\s@]+@[^\s@]+$/.test(address) ? { address, name } : { name };
}
function isPerson(entry: string, wanted: string): boolean {
  const one = person(entry), other = person(wanted);
  return other.address !== undefined ? one.address === other.address : one.name === other.name;
}
function isInside(entry: string, domains: readonly string[]): boolean {
  const domain = person(entry).address?.split("@")[1];
  return domain !== undefined && domains.some((inside) => domain === inside || domain.endsWith(`.${inside}`));
}

type Check = (value: EventValue, wanted: readonly ConditionValue[]) => boolean;
const text = (value: EventValue) => plain(value === null ? "" : String(value));
const list = (value: EventValue) => value as string[];
const anyText = (test: (has: string, wants: string) => boolean): Check => (value, wanted) => wanted.some((one) => test(text(value), plain(String(one))));
const anyItem: Check = (value, wanted) => list(value).some((item) => wanted.some((one) => plain(item) === plain(String(one))));
const anyPerson: Check = (value, wanted) => list(value).some((item) => wanted.some((one) => isPerson(item, String(one))));
const not = (check: Check): Check => (value, wanted) => !check(value, wanted);
const ordered = (test: (has: number, wants: number) => boolean): Check => (value, wanted) => value !== null && wanted.some((one) => test(value as number, one as number));
const same: Check = (value, wanted) => wanted.some((one) => value === one);
const noItems: Check = (value) => list(value).length === 0;

const CHECKS: { [K in EventFieldKind]: Record<typeof COMPARISONS[K][number], Check> } = {
  text: {
    is: anyText((has, wants) => has === wants),
    "is-not": not(anyText((has, wants) => has === wants)),
    contains: anyText((has, wants) => has.includes(wants)),
    "does-not-contain": not(anyText((has, wants) => has.includes(wants))),
    "starts-with": anyText((has, wants) => has.startsWith(wants)),
    "is-empty": (value) => text(value) === "",
    "is-not-empty": (value) => text(value) !== "",
  },
  number: { is: same, "more-than": ordered((has, wants) => has > wants), "less-than": ordered((has, wants) => has < wants) },
  // Nobody means a millisecond.
  time: {
    is: ordered((has, wants) => Math.floor(has / MINUTE) === Math.floor(wants / MINUTE)),
    "more-than": ordered((has, wants) => has > wants),
    "less-than": ordered((has, wants) => has < wants),
  },
  "yes-no": { is: same },
  words: { includes: anyItem, "does-not-include": not(anyItem), "is-empty": noItems, "is-not-empty": not(noItems) },
  people: {
    includes: anyPerson, "does-not-include": not(anyPerson), "is-empty": noItems, "is-not-empty": not(noItems),
    // Someone whose address is not given cannot be shown to be inside.
    "includes-outside": (value, wanted) => list(value).some((item) => !isInside(item, wanted.map(String))),
  },
};

/** `unknown`: it could not be checked, so it does not hold either. */
export type ConditionOutcome = "yes" | "no" | "unknown";

/** What is said not to be there may stand in the part that was cut off. */
const NOT_THERE: ReadonlySet<string> = new Set(["does-not-contain", "does-not-include"]);

/** `cut`: the fields of which only the first part is kept. */
export function checkCondition(condition: RoutineCondition, fields: EventFields, cut: readonly string[] = []): ConditionOutcome {
  if (!Object.hasOwn(CHECKS, condition.kind) || !Object.hasOwn(fields, condition.field)) return "unknown";
  const checks = CHECKS[condition.kind] as Record<string, Check>;
  const value = readEventValue(condition.kind, fields[condition.field]);
  if (value === undefined || !Object.hasOwn(checks, condition.compare)) return "unknown";
  if (needsValues(condition.compare) && !condition.values?.length) return "unknown";
  if (!checks[condition.compare]!(value, condition.values ?? [])) return "no";
  return cut.includes(condition.field) && NOT_THERE.has(condition.compare) ? "unknown" : "yes";
}

/** The first condition that keeps this event from starting the routine. */
export function firstUnmet(conditions: readonly RoutineCondition[], start: string, fields: EventFields, cut: readonly string[] = []): { at: number; outcome: "no" | "unknown" } | null {
  for (const [at, condition] of conditions.entries()) {
    if (condition.start !== undefined && condition.start !== start) continue;
    const outcome = checkCondition(condition, fields, cut);
    if (outcome !== "yes") return { at, outcome };
  }
  return null;
}

function readValue(kind: EventFieldKind, compare: Comparison, raw: unknown): ConditionValue {
  if (kind === "yes-no") {
    if (typeof raw === "boolean") return raw;
    throw new Error("Choose yes or no");
  }
  if (kind === "number" || kind === "time") {
    const value = readEventValue(kind, raw);
    if (typeof value === "number") return value;
    throw new Error(kind === "number" ? "Give a number to compare with" : "Give a date and time to compare with");
  }
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > VALUE_CHARS || /\p{Cc}/u.test(value)) throw new Error(`Give a value of 1 to ${VALUE_CHARS} characters`);
  if (compare !== "includes-outside") return value;
  const domain = value.toLowerCase().replace(/^@/, "");
  if (!DOMAIN.test(domain)) throw new Error("Give a domain, such as example.com");
  return domain;
}

/** One condition in its normal form, or an error that says what is wrong. */
export function readCondition(raw: unknown): RoutineCondition {
  const given = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const unknown = Object.keys(given).find((key) => !["field", "kind", "compare", "values", "start"].includes(key));
  if (unknown !== undefined) throw new Error(`This Hattera does not know "${unknown}" in a condition`);
  const field = typeof given.field === "string" ? given.field.trim() : "";
  if (!field || field.length > NAME_CHARS) throw new Error("Choose a field for each condition");
  const kind = EVENT_FIELD_KINDS.find((one) => one === given.kind);
  if (!kind) throw new Error("A condition needs a field of a known kind");
  const compare = (COMPARISONS[kind] as readonly Comparison[]).find((one) => one === given.compare);
  if (!compare) throw new Error(`Choose how to compare "${field}"`);
  const start = given.start == null ? undefined : typeof given.start === "string" && given.start.trim() ? given.start.trim() : null;
  if (start === null) throw new Error("Choose a start of this routine for the condition");
  const many = given.values == null ? [] : Array.isArray(given.values) ? given.values : [given.values];
  if (many.length > MAX_CONDITION_VALUES) throw new Error(`A condition has at most ${MAX_CONDITION_VALUES} values`);
  if (needsValues(compare) !== many.length > 0) throw new Error(needsValues(compare) ? `Say what "${field}" is compared with` : "This comparison takes no value");
  const values = [...new Set(many.map((value) => readValue(kind, compare, value)))];
  return { field, kind, compare, ...(values.length ? { values } : {}), ...(start ? { start } : {}) };
}
