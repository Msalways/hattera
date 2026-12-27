// What an answer that holds from now on can be about, read from the input a
// tool says it takes. It only ever takes such an answer away: whether a call
// runs is decided in rights.ts, by what the tool can do. It goes by the names
// of the fields, so code in a field called "text" is not seen.
import { createHash } from "node:crypto";

import { nameWords } from "../../shared/outbound.ts";

export interface AnswerKey {
  /** What the answer is kept under: the tool, and which of its operations. */
  name: string;
  /** The shape of the tool's input. Another shape is another question. */
  input: string;
}

type Schema = Readonly<Record<string, unknown>>;
interface Field {
  name: string;
  /** Directly in the input, so that its value can be read from the call. */
  top: boolean;
  /** Everything it can be. */
  schemas: Schema[];
}

/** A field that says which operation the call is, after "_name" and the like. */
const OPERATIONS: ReadonlySet<string> = new Set(["ACTION", "OPERATION", "OP", "METHOD", "TOOL", "FUNCTION", "PROCEDURE", "COMMAND", "CMD"]);
const NAMING: ReadonlySet<string> = new Set(["NAME", "SLUG", "ID", "TYPE", "KEY"]);
/** The input of another call, whatever says which one. */
const PASSED_ON: ReadonlySet<string> = new Set(["ARGUMENTS", "ARGS", "KWARGS", "PARAMS", "PARAMETERS"]);
/** Free text that is itself an instruction, or an address that is called. */
const INSTRUCTIONS: ReadonlySet<string> = new Set(["SCRIPT", "SNIPPET", "COMMAND", "CMD", "EXPRESSION", "EXPR", "EVAL", "SHELL", "BASH", "PYTHON", "JAVASCRIPT", "STATEMENT", "STATEMENTS", "ENDPOINT", "WEBHOOK", "CALLBACK"]);
const ADDRESSES: ReadonlySet<string> = new Set(["URL", "URI", "PATH"]);

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function namesOperation(field: string): boolean {
  const words = nameWords(field);
  while (words.length > 1 && NAMING.has(words.at(-1)!)) words.pop();
  return OPERATIONS.has(words.at(-1) ?? "");
}

const can = (schema: Schema, type: string) => schema.type === undefined || schema.type === type || (Array.isArray(schema.type) && schema.type.includes(type));
const fixed = (schema: Schema): readonly unknown[] | undefined => Array.isArray(schema.enum) ? schema.enum : Object.hasOwn(schema, "const") ? [schema.const] : undefined;
const freeText = (field: Field) => field.schemas.some((schema) => can(schema, "string") && !fixed(schema) && !isRecord(schema.properties) && schema.items === undefined);
/** It takes fields it does not name. Saying nothing about others is not that:
 * a call that has one is told by the call itself. */
const takesMore = (schema: Schema) => (schema.additionalProperties !== undefined && schema.additionalProperties !== false) || schema.patternProperties !== undefined;
const isOpen = (field: Field) => field.schemas.some((schema) => !fixed(schema)
  && ((can(schema, "object") && schema.items === undefined && (!isRecord(schema.properties) || takesMore(schema))) || (can(schema, "array") && schema.type !== undefined && schema.items === undefined)));

function instructs(field: Field, all: readonly Field[]): boolean {
  if (!freeText(field)) return false;
  const words = nameWords(field.name);
  if (words.some((word) => INSTRUCTIONS.has(word) || word.endsWith("QL"))) return true;
  if (words.includes("CODE") && (words.length === 1 || words.includes("SOURCE"))) return true;
  if (words.includes("QUERY")) {
    return all.some(({ name }) => nameWords(name).includes("VARIABLES"))
      || field.schemas.some(({ description }) => typeof description === "string" && /QL\b/.test(description));
  }
  return ADDRESSES.has(words.at(-1)!) && all.some(({ name }) => nameWords(name).includes("METHOD"));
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

/** The input without its explanations, in one order. A field may itself be
 * called "description", so those of `names` are all kept. */
function shapeOf(value: unknown, names = false): unknown {
  if (Array.isArray(value)) return value.map((item) => shapeOf(item));
  if (!isRecord(value)) return value;
  return Object.entries(value)
    .filter(([key]) => names || !["description", "title", "examples", "$comment"].includes(key))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, inner]) => [key, shapeOf(inner, !names && ["properties", "$defs", "definitions"].includes(key))]);
}

/** What an answer to this call would be kept under; undefined when none can
 * hold, because the input does not say what else could be done under it. */
export function answerKey(tool: string, input: unknown, args: unknown = {}): AnswerKey | undefined {
  if (!isRecord(input) || !isRecord(input.properties) || takesMore(input) || !isRecord(args)) return undefined;
  const { properties } = input;
  if (Object.keys(args).some((name) => !Object.hasOwn(properties, name))) return undefined;
  const fields = fieldsOf(input);
  if (!fields || fields.some((field) => instructs(field, fields))) return undefined;
  const open = fields.filter(isOpen);
  if (fields.some((field) => nameWords(field.name).some((word) => PASSED_ON.has(word)) && (open.includes(field) || freeText(field)))) return undefined;

  const operations = fields.filter((field) => namesOperation(field.name) && field.schemas.some((schema) => can(schema, "string")));
  if (operations.some((field) => !field.top || (freeText(field) && open.length > 0))) return undefined;
  const chosen = operations.map((field): [string, unknown] => [field.name, args[field.name] ?? null]);
  if (chosen.some(([, value], at) => value !== null && (typeof value !== "string"
    || !(freeText(operations[at]!) || operations[at]!.schemas.some((schema) => fixed(schema)?.includes(value)))))) return undefined;
  return {
    name: chosen.length ? JSON.stringify([tool, ...chosen]) : tool,
    input: createHash("sha256").update(JSON.stringify([tool, shapeOf(input)])).digest("hex"),
  };
}
