// Bring your setup, piece 1: the head of a file other tools wrote. Theirs is
// full YAML (folded descriptions, lists), which shared/skill-md.ts does not
// read on purpose; what is kept later is written in that plain form.
import { parseDocument } from "yaml";

export interface Headed {
  fields: Record<string, unknown>;
  body: string;
}

export function readHead(raw: string): Headed {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { fields: {}, body: text.trim() };
  const body = text.slice(match[0].length).trim();
  return { fields: yamlFields(match[1]!) ?? plainFields(match[1]!), body };
}

function yamlFields(head: string): Record<string, unknown> | null {
  try {
    const parsed = parseDocument(head, { logLevel: "silent" });
    if (parsed.errors.length) return null;
    const value: unknown = parsed.toJS({ maxAliasCount: 20 });
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return null;
  }
}

/** A head that is not quite YAML ("description: use when: ..."), as several
 * tools accept it: one `key: value` a line. */
function plainFields(head: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const line of head.split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]!] = pair[2]!.replace(/^(["'])(.*)\1$/, "$2").trim();
  }
  return fields;
}

/** One line of text, or "" for anything else. */
export const oneLine = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** A list as YAML gives it, or as one comma-separated line. */
export function listOf(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return parts.map(oneLine).filter(Boolean);
}
