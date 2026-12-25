// What a tool call is about to do, in words a chip or a permission card can
// show. Redacted before it is cut: a command line is where credentials get
// pasted, and a key sliced in half would slip past the shapes redaction knows.
import { MAX_QUESTION_TEXT } from "../shared/ask-question.ts";
import { redactSecrets, redactSecretsInText } from "./redact.ts";

/** Display-only excerpt, never the raw protocol payload. Bound traversal and
 * omit binary bodies before redacting; truncate only AFTER redaction so a
 * credential cannot be cut in half and escape detection. */
export function toolDetailPreview(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  let budget = 200;
  let textBudget = 256_000;
  const bounded = (item: unknown, depth = 0): unknown => {
    if (--budget < 0 || depth > 6) return "[additional data omitted]";
    if (typeof item === "string") {
      if (item.length > textBudget) return "[large content omitted]";
      if (/^data:[^,\s]+;base64,/i.test(item)) return "[binary content omitted]";
      // MCP frequently puts JSON inside text content. Recover its field
      // names so short credentials get the same masking as native objects.
      if (/^\s*[[{]/.test(item)) {
        try { return bounded(JSON.parse(item), depth + 1); }
        catch { /* ordinary text/code: use the content redactor below */ }
      }
      textBudget -= item.length;
      return item;
    }
    if (typeof item === "bigint") return String(item);
    if (item === null || typeof item !== "object") return item;
    if (Array.isArray(item)) return item.slice(0, 40).map((child) => bounded(child, depth + 1)).concat(item.length > 40 ? ["[additional items omitted]"] : []);
    const entries = Object.entries(item);
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, child] of entries.slice(0, 40)) {
      result[key] = /token|secret|password|passwd|cookie|authorization|api.?key|(^|[_.-])keys?$/i.test(key)
        ? "[redacted]"
        : /^(data|base64|blob)$/i.test(key) && typeof child === "string"
          ? "[binary content omitted]"
          : bounded(child, depth + 1);
    }
    if (entries.length > 40) result["…"] = "[additional fields omitted]";
    return result;
  };
  const safe = redactSecrets(bounded(value));
  const text = typeof safe === "string" ? safe : JSON.stringify(safe, null, 2);
  if (!text?.trim() || text === "{}" || text === "[]") return undefined;
  return text.length > 6_000 ? `${text.slice(0, 6_000)}\n[… preview shortened]` : text;
}

const LIMIT = 200;

function fieldsOf(input: unknown): Record<string, unknown> | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}

const cut = (text: string, limit: number) => redactSecretsInText(text).trim().slice(0, limit);

/** The shell command a tool call runs, on one redacted line of at most 200
 * characters — what rides beside the tool name on the chip and what the
 * Verify card reads as a step. Only a command: a Read's path or a fetch's
 * URL is not something the bot ran, so those calls carry no summary. */
export function commandSummary(input: unknown): string | undefined {
  const command = fieldsOf(input)?.command;
  if (typeof command !== "string") return undefined;
  return cut(command.replace(/\s*[\r\n]+\s*/g, " "), LIMIT);
}

/** Fields a tool's input names a file or folder in: Claude's Edit, Write,
 * MultiEdit and Read (file_path), NotebookEdit (notebook_path), Grep, Glob
 * and LS (path). */
const PATH_FIELDS = ["file_path", "notebook_path", "path"] as const;

/** Text that reads as a path: absolute (`/x`, `C:\\x`, `\\\\host\\x`), or
 * relative by its own mark (`.`, `..`, `./x`, `../x`, `~`, `~/x`). Plain
 * text with a `/` in it (`and/or`) is not. */
const PATH_TEXT = /^(?:\/|[A-Za-z]:[\\/]|\\\\|\.\.?(?:[\\/]|$)|~(?:[\\/]|$))/;
/** How deep into an MCP tool's input paths are looked for. */
const MCP_PATH_DEPTH = 3;

/** The paths a tool's input names, whole and unredacted: for rules that
 * judge where an action lands, never for display. An MCP server's tool is
 * free to put its paths anywhere, so for one every text that reads as a
 * path counts, nested up to MCP_PATH_DEPTH levels. Undefined when it names
 * none. */
export function toolInputPaths(input: unknown, tool?: string): string[] | undefined {
  const fields = fieldsOf(input);
  if (!fields) return undefined;
  const found = PATH_FIELDS.map((field) => fields[field]).filter((value): value is string => typeof value === "string" && value !== "");
  const walk = (value: unknown, depth: number) => {
    if (typeof value === "string") {
      if (PATH_TEXT.test(value)) found.push(value);
    } else if (value && typeof value === "object" && depth < MCP_PATH_DEPTH) {
      for (const inner of Array.isArray(value) ? value : Object.values(value)) walk(inner, depth + 1);
    }
  };
  if (tool?.startsWith("mcp__")) walk(fields, 0);
  const paths = [...new Set(found)];
  return paths.length ? paths : undefined;
}

/** Fields that hold a command, whatever the tool is called. */
const COMMAND_FIELD = /^(?:shell_?)?(?:commands?|cmds?|scripts?)(?:_?(?:line|string|text))?$|^argv$/i;
/** What a program is given beside it, in a field of its own. */
const ARGUMENT_FIELD = /^(?:args|arguments|argv|parameters)$/i;
/** A shell given its command as one word: `bash -c 'cat x'`. */
const INLINE_SHELL = /\b(?:ba|z|da|k|c|tc|fi)?sh(?:\.exe)?["']?\s+(?:-\S+\s+)*-\w*c\b/i;
/** Outside quotes a shell takes a Windows path's `\` for its own. */
const unquoted = (text: string) => (process.platform === "win32" ? text.replaceAll("\\", "/") : text);
const quoted = (word: string) => (/^[\w./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** Every command a tool's input carries, at any depth: a string, a list of
 * words, a list of commands, or a program with its arguments beside it. One
 * that can be read in more than one way is given in each, so that a rule can
 * hold for all of them: a list as words and as a line, and a shell's inline
 * command also without its quotes. null when a field that holds a command has
 * something else in it. For rules that judge where an action lands. */
export function toolInputCommands(input: unknown): string[] | null {
  const found = new Set<string>();
  const line = (text: string) => {
    if (!text.trim()) return;
    found.add(text);
    if (INLINE_SHELL.test(text)) found.add(unquoted(text.replace(/["']/g, "")));
  };
  const words = (list: readonly string[]) => {
    line(list.map(quoted).join(" "));
    line(unquoted(list.join(" ")));
  };
  const texts = (value: unknown): string[] | null =>
    typeof value === "string" ? [value] : Array.isArray(value) && value.every((part) => typeof part === "string") ? value : null;
  const walk = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.every(walk);
    const fields = fieldsOf(value);
    if (!fields) return true;
    const beside = Object.entries(fields).filter(([name]) => ARGUMENT_FIELD.test(name)).flatMap(([, given]) => texts(given) ?? []);
    return Object.entries(fields).every(([name, given]) => {
      if (!COMMAND_FIELD.test(name) || given === null || given === undefined) return walk(given);
      const parts = texts(given);
      if (parts === null) {
        // commands written as objects of their own
        const before = found.size;
        return typeof given === "object" && walk(given) && found.size > before;
      }
      if (typeof given === "string") line(given);
      else {
        words(parts);
        if (/s$/i.test(name)) parts.forEach(line);
      }
      if (beside.length && !ARGUMENT_FIELD.test(name)) {
        words([...parts, ...beside]);
        line([...parts, ...beside.map(quoted)].join(" "));
      }
      return true;
    });
  };
  return walk(input) ? [...found] : null;
}

/** Every text in a tool's input, at any depth, with the field it is in; a
 * field's own name counts as a text too. */
export function toolInputTexts(input: unknown, field = ""): Array<{ field: string; text: string }> {
  if (typeof input === "string") return [{ field, text: input }];
  if (Array.isArray(input)) return input.flatMap((part) => toolInputTexts(part, field));
  return Object.entries(fieldsOf(input) ?? {}).flatMap(([name, value]) => [{ field: "", text: name }, ...toolInputTexts(value, name)]);
}

/** Fields that say where a command runs. */
export const FOLDER_FIELD = /^(?:cwd|pwd|chdir|(?:(?:current|working|work|base|root|project|run)_?)?(?:dir|directory|folder))$/i;

/** Where an absolute path, or one from the home folder, starts in a text: not
 * inside a word or a relative path, but right after a one-letter option, and
 * right after an @, which is how some programs are handed a file to send. A
 * name has to follow the slash, so the two slashes of a comment are no path. */
const PATH_START = /(?:~|\$HOME\b|\$\{HOME\}|\$env:USERPROFILE\b|%USERPROFILE%)[\\/]|(?:(?<![\w.~%+\-\\/])|(?<=(?<![\w-])-[A-Za-z]))\/+(?=[\w.~$%@-])/gi;
const DRIVE_START = /(?<![A-Za-z])[A-Za-z]:[\\/]/g;
const MAX_PATH_TEXT = 4_096;
/** Reading stops past this many, so that a long text costs little. */
export const MAX_PATHS_IN_TEXT = 5_000;

/** Every absolute path a longer text may hold, home written out: each up to the
 * first character that commonly ends one, and up to the end of its quotes or
 * line, since a name may have a space. Reads more than there is, never what is
 * put together when the text runs. */
export function pathsInText(text: string, home: string, platform: NodeJS.Platform = process.platform): string[] {
  const found = new Set<string>();
  for (const { index, 0: start } of [...text.matchAll(PATH_START), ...(platform === "win32" ? text.matchAll(DRIVE_START) : [])]) {
    if (found.size > MAX_PATHS_IN_TEXT) break;
    const rest = text.slice(index, index + MAX_PATH_TEXT);
    const fromHome = /^[~$%]/.test(start);
    const put = (path: string) => found.add(fromHome ? `${home}/${path.slice(start.length)}` : path);
    const line = /^[^"'`\r\n\0]*/.exec(rest)![0];
    const word = /^[^\s<>|;&(){}[\],*?]*/.exec(line)![0];
    for (const path of [line, line.replace(/\\ /g, " "), word, word.replace(/[.:!]+$/, "")]) put(path);
  }
  return [...found];
}

/** The input without its commands: they are read as commands, not as paths. */
export function withoutCommands(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(withoutCommands);
  const fields = fieldsOf(input);
  return fields ? Object.fromEntries(Object.entries(fields).filter(([name]) => !COMMAND_FIELD.test(name)).map(([name, value]) => [name, withoutCommands(value)])) : input;
}

/** The permission card's subtitle: the question asked, else the command as
 * the bot wrote it (newlines kept — a multi-line command reads on the card
 * the way it will run), else the URL, else the arguments as JSON. Undefined
 * when there is nothing to say (no input, or an empty object). */
export function askInputSummary(input: unknown): string | undefined {
  const fields = fieldsOf(input);
  if (!fields) return undefined;
  if (typeof fields.question === "string") return cut(fields.question, MAX_QUESTION_TEXT);
  if (typeof fields.command === "string") return cut(fields.command, LIMIT);
  if (typeof fields.url === "string") return cut(fields.url, LIMIT);
  const text = JSON.stringify(fields);
  return text === "{}" ? undefined : cut(text, LIMIT);
}
