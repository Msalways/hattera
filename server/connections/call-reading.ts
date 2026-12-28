// What one call to an app says of itself, read once: from the tool's name, the
// input the tool takes and the values it is given. The verdict in rights.ts and
// what an answer that holds from now on can be about both come from here. These
// are the app's and the engine's words, so they are only believed to be
// stricter, or for plain reading.
import { createHash } from "node:crypto";

import type { AppRight } from "../../shared/app-rights.ts";
import { nameWords, READ_VERBS, SEND_VERBS, wordsSend } from "../../shared/outbound.ts";

export interface AnswerKey {
  /** What the answer is kept under: the tool, and which of its operations. */
  name: string;
  /** The shape of the tool's input. Another shape is another question. */
  input: string;
}

export interface CallReading {
  /** What the call says it does; empty when that cannot be told. */
  rights: AppRight[];
  /** The operation it names, when it names exactly one, directly in the input. */
  operation?: string;
  /** It pays or moves money. */
  pays: boolean;
  /** It takes an amount, so one that sends pays. */
  hasAmount: boolean;
  /** Every text in the call, and every switch that is on, in lower case. */
  says: ReadonlySet<string>;
  /** Undefined when no answer can hold: the call carries instructions of its
   * own, or the input does not say what else could be done under it. */
  lasting?: AnswerKey;
}

type Schema = Readonly<Record<string, unknown>>;
interface Field {
  name: string;
  /** Directly in the input, so that its value can be read from the call. */
  top: boolean;
  /** Everything it can be. */
  schemas: Schema[];
}
/** One value in the call, and the field it is in. */
interface Given { field: string; value: unknown }

const READING: ReadonlySet<string> = new Set([...READ_VERBS, "QUERY", "DESCRIBE", "SHOW", "BROWSE"]);
/** Those that also say it at the end of a name. The others are things there: a list, a view. */
const READING_LAST: ReadonlySet<string> = new Set(["GET", "FETCH", "SEARCH", "FIND", "RETRIEVE", "LOOKUP"]);
/** Something will be gone, or not be as it was. */
const DELETING: ReadonlySet<string> = new Set(["DELETE", "DELETES", "REMOVE", "DROP", "DESTROY", "PURGE", "ERASE", "WIPE", "TRUNCATE", "TRASH", "UNPUBLISH", "RESET", "OVERWRITE", "REVOKE", "UNINSTALL", "KILL"]);
/** Something runs. */
const RUNNING: ReadonlySet<string> = new Set(["RUN", "EXECUTE", "EXEC", "EVAL"]);
/** Reading is not all it does. */
const MORE: ReadonlySet<string> = new Set([...RUNNING, "INVOKE", "TRIGGER", "SQL", "AND", "THEN", "OUT", "MOVE", "RENAME", "BUY", "ORDER", "BOOK", "SUBMIT", "CANCEL", "UNSUBSCRIBE", "INSTALL", "SELL", "SALE", "CLEAR", "APPROVE"]);
/** Those of them that are as often a thing: a workflow run, an order. */
const THINGS: ReadonlySet<string> = new Set(["RUN", "ORDER", "BOOK"]);
const PAYING: ReadonlySet<string> = new Set(["PAY", "PAYOUT", "PAYOUTS", "PAYMENT", "PAYMENTS", "REFUND", "CHARGE", "MONEY", "FUNDS", "BUY", "PURCHASE", "CHECKOUT"]);
const BIN = /\b(?:TRASH|DELETED\w*|SPAM|BIN)\b/;

/** A field that says which operation the call is, after "_name" and the like. */
const OPERATIONS: ReadonlySet<string> = new Set(["ACTION", "OPERATION", "OP", "METHOD", "TOOL", "FUNCTION", "PROCEDURE", "COMMAND", "CMD"]);
const NAMING: ReadonlySet<string> = new Set(["NAME", "SLUG", "ID", "TYPE", "KEY"]);
/** The input of another call, whatever says which one. */
const PASSED_ON: ReadonlySet<string> = new Set(["ARGUMENTS", "ARGS", "KWARGS", "PARAMS", "PARAMETERS"]);
/** Free text that is itself an instruction. */
const INSTRUCTIONS: ReadonlySet<string> = new Set(["SCRIPT", "SNIPPET", "COMMAND", "CMD", "SHELL", "BASH", "PYTHON", "JAVASCRIPT"]);
/** The same in a tool whose name says that it runs something. */
const RUN_FROM: ReadonlySet<string> = new Set(["CODE", "QUERY", "INPUT", "SOURCE", "PROGRAM", "PROMPT", "INSTRUCTIONS", "MACRO", "CELL", "TEXT"]);
/** Free text that decides what a call reaches. Reading by it is only reading. */
const REACHES: ReadonlySet<string> = new Set(["EXPRESSION", "EXPR", "EVAL", "STATEMENT", "STATEMENTS", "ENDPOINT", "WEBHOOK", "CALLBACK"]);
const ADDRESSES: ReadonlySet<string> = new Set(["URL", "URI", "PATH"]);
/** What a field ends with that only says which one: of a statement, a script. */
const WHICH: ReadonlySet<string> = new Set(["ID", "VERSION", "NUMBER"]);
/** Query languages other than those that can only look. */
const QUERY_LANGUAGE = /\b(?![JC]QL\b)\w*QL\b/;
const QUERY_TEXT = /(?:^|;)\s*(?:select\b[^;]*\bfrom\b|with\b[^;]*\bas\s*\(|insert\s+into\b|update\s+\S+\s+set\b|(?:delete|merge)\s+(?:from|into)\b|(?:drop|alter|create|truncate)\s+(?:table|database|schema)\b|(?:mutation|subscription)\b[^;{]*\{)/i;

/** The methods of a web request that do more than look, wherever they stand. */
const REQUEST = /^\s*(?:POST|PUT|PATCH|DELETE)\s*$/;
const LOOKS = /^(?:GET|HEAD|OPTIONS)$/i;

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hasAny = (words: readonly string[], set: ReadonlySet<string>) => words.some((word) => set.has(word));

/** The words of a name; "HTMLDelete" is two. */
const wordsOf = (name: string) => nameWords(name.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2"));

export function namesOperation(field: string): boolean {
  const words = nameWords(field);
  while (words.length > 1 && NAMING.has(words.at(-1)!)) words.pop();
  const last = words.at(-1) ?? "";
  // A payment method and a call to action are none.
  return OPERATIONS.has(last) && (!["ACTION", "METHOD"].includes(last) || words.length === 1 || ["HTTP", "TOOL"].includes(words.at(-2)!));
}

/** A reading word first or last, and no other that does more. */
function onlyReads(words: readonly string[]): boolean {
  const at = READING.has(words[0] ?? "") ? 0 : READING_LAST.has(words.at(-1) ?? "") ? words.length - 1 : -1;
  const isThing = (word: string, index: number) => THINGS.has(word) && (index > 1 || index === words.length - 1) && !["AND", "THEN", "OR", "TO"].includes(words[index - 1]!);
  return at >= 0 && !wordsSend(words.filter((_, index) => index !== at))
    && !words.some((word, index) => SEND_VERBS.has(word) || (MORE.has(word) && !isThing(word, index)));
}

const can = (schema: Schema, type: string) => schema.type === undefined || schema.type === type || (Array.isArray(schema.type) && schema.type.includes(type));
const fixed = (schema: Schema): readonly unknown[] | undefined => Array.isArray(schema.enum) ? schema.enum : Object.hasOwn(schema, "const") ? [schema.const] : undefined;
const freeText = (field: Field) => field.schemas.some((schema) => can(schema, "string") && !fixed(schema) && !isRecord(schema.properties) && schema.items === undefined);
/** It takes fields it does not name. Saying nothing about others is not that:
 * a call that has one is told by the call itself. */
const takesMore = (schema: Schema) => (schema.additionalProperties !== undefined && schema.additionalProperties !== false) || schema.patternProperties !== undefined;
const isOpen = (field: Field) => field.schemas.some((schema) => !fixed(schema)
  && ((can(schema, "object") && schema.items === undefined && (!isRecord(schema.properties) || takesMore(schema))) || (can(schema, "array") && schema.type !== undefined && schema.items === undefined)));

const acts = (name: string) => { const words = wordsOf(name); return hasAny(words, SEND_VERBS) || hasAny(words, DELETING); };
/** The same for a switch, by all the words that do more in a name. An order or
 * a run that is included is only shown. */
const switchActs = (name: string) => { const words = wordsOf(name); return acts(name) || words.some((word) => MORE.has(word) && !(words[0] === "INCLUDE" && THINGS.has(word))); };
/** A field that says which operation the call is without being called so: one
 * of its fixed values sends or deletes, or it is a switch that does. */
const choosesOperation = (field: Field) => field.schemas.some((schema) => fixed(schema)?.some((value) => typeof value === "string" && acts(value)));
const switchesOperation = (field: Field) => switchActs(field.name) && field.schemas.some((schema) => schema.type !== undefined && can(schema, "boolean"));

/** Whether free text in this field is code, a command or a query that can do
 * more than look. `value` is what the call gives, where it gives any. */
function instructs({ name, schemas = [] }: { name: string; schemas?: readonly Schema[] }, runs: boolean, value = ""): boolean {
  const words = nameWords(name);
  const last = words.at(-1) ?? "";
  if (WHICH.has(last)) return false;
  if (hasAny(words, INSTRUCTIONS) || QUERY_LANGUAGE.test(words.join(" ")) || (runs && RUN_FROM.has(last))) return true;
  // A code can be that of a coupon.
  if (words.includes("CODE")) return words.includes("SOURCE") || (words.length === 1 && !/^[\w.-]*$/.test(value));
  return words.includes("QUERY") && (QUERY_TEXT.test(value) || schemas.some(({ description }) => typeof description === "string" && QUERY_LANGUAGE.test(description)));
}

/** Every field of the input at any depth; undefined when it cannot be read. */
function fieldsOf(input: Schema): Field[] | undefined {
  const fields: Field[] = [];
  const open: unknown[] = [];
  let readable = true;
  /** The plain schemas behind references and choices. */
  const plain = (value: unknown): Schema[] => {
    if (value === true) return [{}];
    if (value === false) return [];
    // One that is made of itself has no end to read.
    if (!isRecord(value) || open.includes(value)) { readable = false; return []; }
    open.push(value);
    const { $ref, ...own } = value;
    const others: Schema[] = [];
    if ($ref !== undefined) {
      const path = typeof $ref === "string" && $ref.startsWith("#/") ? $ref.slice(2).split("/") : undefined;
      const target = path?.reduce<unknown>((at, step) => isRecord(at) && Object.hasOwn(at, step) ? at[step] : undefined, input);
      others.push(...plain(target));
    }
    for (const choice of ["anyOf", "oneOf", "allOf"]) {
      if (own[choice] === undefined) continue;
      if (!Array.isArray(own[choice])) { readable = false; continue; }
      others.push(...own[choice].flatMap(plain));
    }
    const says = (schema: Schema) => ["type", "properties", "items", "enum", "const"].some((key) => schema[key] !== undefined);
    const parts: Schema[] = says(own) || !others.length ? [own, ...others.filter(says)] : others.map((part) => ({ description: own.description, ...part }));
    // Each field of an object, and what a list holds as the list itself.
    const all = parts.flatMap((part) => part.items === undefined ? [part] : [part, ...plain(part.items)]);
    open.pop();
    return all;
  };
  const visit = (name: string, value: unknown, top: boolean, depth: number) => {
    if (depth > 12) { readable = false; return; }
    const schemas = plain(value);
    fields.push({ name, top, schemas });
    for (const schema of schemas) if (isRecord(schema.properties)) {
      for (const [inner, declared] of Object.entries(schema.properties)) visit(inner, declared, false, depth + 1);
    }
  };
  for (const [name, declared] of Object.entries(input.properties as Schema)) visit(name, declared, true, 0);
  return readable ? fields : undefined;
}

/** Every single value in the call, at any depth. */
function givenIn(value: unknown, field = ""): Given[] {
  if (Array.isArray(value)) return value.flatMap((item) => givenIn(item, field));
  return isRecord(value) ? Object.entries(value).flatMap(([name, inner]) => givenIn(inner, name)) : [{ field, value }];
}

/** The input without its explanations, in one order. A field may itself be
 * called "description", so those of `names` are all kept. */
function shapeOf(value: unknown, names = false): unknown {
  if (Array.isArray(value)) return value.map((item) => shapeOf(item));
  if (!isRecord(value)) return value;
  return Object.entries(value)
    .filter(([key]) => names || !["description", "title", "examples", "$comment", "default"].includes(key))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, inner]) => [key, ["enum", "required", "type"].includes(key) && Array.isArray(inner)
      ? inner.map((item) => JSON.stringify(item)).sort() : shapeOf(inner, !names && ["properties", "$defs", "definitions"].includes(key))]);
}

/** What an answer to this call would be kept under; undefined when none can
 * hold, because the input does not say what else could be done under it. */
function keyOf(tool: string, input: Schema, fields: readonly Field[], values: Schema, runs: boolean): AnswerKey | undefined {
  if (takesMore(input) || Object.keys(values).some((name) => !Object.hasOwn(input.properties as Schema, name))) return undefined;
  const open = fields.filter(isOpen);
  const byMethod = fields.some(({ name, schemas }) => (namesOperation(name) && nameWords(name).includes("METHOD"))
    || schemas.some((schema) => fixed(schema)?.some((value) => typeof value === "string" && REQUEST.test(value))));
  const hasVariables = fields.some(({ name }) => nameWords(name).includes("VARIABLES"));
  const chosen: Array<[string, string | null]> = [];
  for (const field of fields) {
    const words = nameWords(field.name);
    const last = words.at(-1) ?? "";
    const free = freeText(field);
    if (free && (instructs(field, runs) || (hasAny(words, REACHES) && !WHICH.has(last)) || (byMethod && ADDRESSES.has(last)) || (hasVariables && words.includes("QUERY")))) return undefined;
    if (hasAny(words, PASSED_ON) && (free || open.includes(field))) return undefined;

    const byName = namesOperation(field.name) && field.schemas.some((schema) => can(schema, "string"));
    const isSwitch = !byName && switchesOperation(field);
    if (!byName && !isSwitch && !choosesOperation(field)) continue;
    if (!field.top || (free && open.length > 0)) return undefined;
    const value = values[field.name] ?? null;
    if (isSwitch && typeof value === "boolean") chosen.push([field.name, value ? field.name : null]);
    else if (value === null || (typeof value === "string" && (free || field.schemas.some((schema) => fixed(schema)?.includes(value))))) chosen.push([field.name, value]);
    else return undefined;
  }
  return {
    name: chosen.length ? JSON.stringify([tool, ...chosen]) : tool,
    input: createHash("sha256").update(JSON.stringify([tool, shapeOf(input)])).digest("hex"),
  };
}

export function readCall(app: string, tool: string, takes: unknown, args: unknown = {}): CallReading {
  // One that takes nothing at all may leave out its empty list of fields.
  const input = isRecord(takes) && takes.properties === undefined && takes.additionalProperties === false ? { ...takes, properties: {} } : takes;
  const fields = isRecord(input) && isRecord(input.properties) ? fieldsOf(input) : undefined;
  const named = (name: string) => fields?.filter((field) => field.name === name) ?? [];
  // What is left out of the call is what the app takes instead.
  const values: Record<string, unknown> = isRecord(args) ? { ...args } : {};
  for (const { name, top, schemas } of fields ?? []) {
    const byDefault = schemas.find((schema) => schema.default !== undefined)?.default;
    if (top && byDefault !== undefined && !Object.hasOwn(values, name)) values[name] = byDefault;
  }
  const given = givenIn(isRecord(args) ? values : args);

  const words = wordsOf(tool);
  // Many names begin with the app's own. It is taken off only to find the verb.
  const own = wordsOf(app);
  const prefix = own.length > 0 && own.every((word, at) => words[at] === word) ? own : [];
  const action = words.slice(prefix.length);
  const startsReading = READING.has(action[0] ?? "");
  // Nothing is known of the words in letters outside ASCII.
  const nameReads = onlyReads(action) && !hasAny(prefix, SEND_VERBS) && !hasAny(prefix, MORE) && !/[^\x20-\x7e]/.test(tool);
  const runs = words.some((word) => QUERY_LANGUAGE.test(word)) || (!nameReads && hasAny(words, RUNNING));

  const texts = given.filter((one): one is { field: string; value: string } => typeof one.value === "string");
  const switches = given.filter(({ value }) => value === true).map(({ field }) => field);
  // In small letters "post" is an ordinary word too, unless there is an address.
  const hasAddress = texts.some(({ field, value }) => ADDRESSES.has(nameWords(field).at(-1) ?? "") || /^(?:https?:\/)?\//i.test(value));
  const isRequest = (value: string) => REQUEST.test(hasAddress ? value.toUpperCase() : value);
  const operations = texts.filter(({ field, value }) => namesOperation(field) || isRequest(value));
  /** What the fields that are not called so say is done. */
  const aside = [...texts.filter(({ field, value }) => acts(value) && named(field).some(choosesOperation)).map(({ value }) => value), ...switches.filter(switchActs)].map(wordsOf);
  const instructed = texts.some(({ field, value }) => {
    const known = named(field);
    return (!known.length || known.some(freeText)) && instructs({ name: field, schemas: known.flatMap(({ schemas }) => schemas) }, runs, value);
  });

  const reads = nameReads && !instructed && !aside.length && operations.every(({ value }) => LOOKS.test(value) || (/^[A-Za-z][\w.-]*$/.test(value) && onlyReads(wordsOf(value))));
  // Beside a name that reads, a word aside may be what is read: that is unclear.
  const said = [...operations.map(({ value }) => wordsOf(value)), ...(nameReads ? [] : aside)];
  // A place is named in a few words; a longer text is about something.
  const inBin = [tool, ...texts.map(({ value }) => value).filter((value) => value.trim().split(/\s+/).length <= 3)].some((text) => BIN.test(wordsOf(text).join(" ")));
  const rights: AppRight[] = [];
  if (said.some(wordsSend) || (!startsReading && [action, words, ...said.map((more) => [...action, ...more])].some(wordsSend))) rights.push("send");
  // "getDELETEall" has its word in capitals only.
  if ([words, tool.match(/[A-Z]{3,}/g) ?? [], ...said].some((some) => hasAny(some, DELETING)) || (!reads && inBin)) rights.push("delete");
  if (!rights.length && reads) rights.push("read");

  // A request in free text says nothing of the next one.
  const freeRequest = texts.some(({ field, value }) => isRequest(value) && !namesOperation(field) && !named(field).some(choosesOperation));
  const key = isRecord(input) && fields && isRecord(args) && !instructed && !freeRequest ? keyOf(tool, input, fields, values, runs) : undefined;
  return {
    rights,
    ...(operations.length === 1 && values[operations[0]!.field] === operations[0]!.value ? { operation: operations[0]!.value } : {}),
    pays: hasAny(words, PAYING),
    hasAmount: [...(fields ?? []).map(({ name }) => name), ...given.map(({ field }) => field)].some((name) => nameWords(name).includes("AMOUNT")),
    says: new Set([...texts.map(({ value }) => value), ...switches].map((text) => text.trim().toLowerCase())),
    ...(key ? { lasting: key } : {}),
  };
}
