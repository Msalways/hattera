// Each engine's native tool calls, read into typed ToolFacts (SV-02). One
// reader per engine family; a tool a reader does not know returns undefined,
// and the call keeps only its transcript row. The builders in
// server/live/tool-events.ts bound and redact everything kept here.
import type { ToolFacts, ToolResultFacts } from "../../shared/tool-events.ts";
import { boundText, commandResult, editFacts, mergeEdits, resultText, TOOL_EVENT_LIMITS, unifiedDiffFacts } from "../live/tool-events.ts";

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const lineCount = (content: string) => (content === "" ? 0 : content.replace(/\n$/, "").split("\n").length);
const command = (value: unknown): string | undefined =>
  typeof value === "string" ? value : Array.isArray(value) && value.every((part) => typeof part === "string") ? value.join(" ") : undefined;

function read(paths: Array<string | undefined>): ToolFacts | undefined {
  const known = paths.filter((path): path is string => Boolean(path));
  return known.length ? { type: "read", paths: known.slice(0, TOOL_EVENT_LIMITS.paths).map((path) => boundText(path)) } : undefined;
}
const run = (line: string | undefined, cwd?: string): ToolFacts | undefined =>
  line ? { type: "command", command: boundText(line), ...(cwd ? { cwd: boundText(cwd) } : {}) } : undefined;
const search = (query: string | undefined, path?: string): ToolFacts | undefined =>
  query ? { type: "search", query: boundText(query), ...(path ? { path: boundText(path) } : {}) } : undefined;
const saved = (path: string | undefined, content: string | undefined): ToolFacts | undefined =>
  path && content !== undefined ? { type: "file_saved", path: boundText(path), lines: lineCount(content) } : undefined;

/** Claude Code's tools (and the fake engine's, which uses their names). */
export function claudeToolFacts(name: string, input: unknown): ToolFacts | undefined {
  const f = fieldsOf(input) ?? {};
  switch (name) {
    case "Read":
    case "NotebookRead":
      return read([text(f.file_path) ?? text(f.notebook_path)]);
    case "LS":
      return read([text(f.path)]);
    case "Edit": {
      const path = text(f.file_path);
      const before = text(f.old_string);
      const after = text(f.new_string);
      return path && before !== undefined && after !== undefined ? editFacts(path, before, after) : undefined;
    }
    case "MultiEdit": {
      const path = text(f.file_path);
      if (!path || !Array.isArray(f.edits)) return undefined;
      const edits = f.edits.flatMap((edit) => {
        const e = fieldsOf(edit);
        const before = text(e?.old_string);
        const after = text(e?.new_string);
        return before !== undefined && after !== undefined ? [editFacts(path, before, after)] : [];
      });
      return edits.length ? mergeEdits(path, edits) : undefined;
    }
    case "Write":
      return saved(text(f.file_path), text(f.content));
    case "Bash":
      return run(text(f.command));
    case "Grep":
    case "Glob":
      return search(text(f.pattern), text(f.path));
    case "Task":
    case "Agent": {
      const task = text(f.description) ?? text(f.prompt);
      return task ? { type: "helper", task: boundText(task), ...(text(f.subagent_type) ? { agent: boundText(text(f.subagent_type)!) } : {}) } : undefined;
    }
    default:
      return undefined;
  }
}

/** The exit code a shell tool's text reports ("Exit code 1", "exited with code 2"). */
export function exitCodeIn(output: string | undefined): number | undefined {
  const match = /\b(?:exit(?:ed)?(?: with)? code|exit status)[:\s]+(-?\d+)/i.exec(output ?? "");
  return match ? Number(match[1]) : undefined;
}

/** A shell tool's result from its text: the code it reports, else 0 for a
 * success and unknown for a failure. */
export function shellResult(content: unknown, ok: boolean): ToolResultFacts {
  const output = resultText(content);
  return commandResult(output, exitCodeIn(output) ?? (ok ? 0 : null));
}

/** Codex app-server items: commands, file changes. */
export function codexToolFacts(item: Fields): ToolFacts | undefined {
  if (item.type === "commandExecution") return run(command(item.command), text(item.cwd));
  if (item.type === "fileChange" && Array.isArray(item.changes)) {
    const changes = item.changes.map(fieldsOf).filter((change): change is Fields => Boolean(change && text(change.path)));
    if (!changes.length) return undefined;
    // An update's diff is unified; a new file's is its content, every line added.
    const edits = changes.map((change) => unifiedDiffFacts(text(change.path)!, text(change.diff) ?? ""));
    const first = edits[0]!;
    if (edits.length === 1) return first;
    return { ...mergeEdits(first.path, edits), otherPaths: edits.slice(1).map((edit) => edit.path).slice(0, TOOL_EVENT_LIMITS.paths) };
  }
  return undefined;
}

export function codexToolResult(item: Fields): ToolResultFacts | undefined {
  if (item.type !== "commandExecution") return undefined;
  return commandResult(text(item.aggregatedOutput), typeof item.exitCode === "number" ? item.exitCode : null);
}

/** ACP agents (Gemini, Qwen, OpenCode, Cline...): read by the protocol's
 * `kind`, with the diff the agent attaches as content. */
export function acpToolFacts(call: Fields): ToolFacts | undefined {
  const raw = fieldsOf(call.rawInput) ?? {};
  const locations = Array.isArray(call.locations) ? call.locations.map((location) => text(fieldsOf(location)?.path)) : [];
  switch (call.kind) {
    case "read":
      return read(locations.length ? locations : [text(raw.path) ?? text(raw.file_path) ?? text(raw.absolute_path)]);
    case "edit": {
      const diffs = (Array.isArray(call.content) ? call.content : []).map(fieldsOf)
        .filter((content): content is Fields => content?.type === "diff" && typeof content.path === "string" && typeof content.newText === "string");
      if (!diffs.length) return undefined;
      const edits = diffs.map((diff) => editFacts(diff.path as string, text(diff.oldText) ?? "", diff.newText as string));
      return edits.length === 1 ? edits[0] : { ...mergeEdits(edits[0]!.path, edits), otherPaths: edits.slice(1).map((edit) => edit.path) };
    }
    case "execute":
      return run(command(raw.command) ?? text(call.title), text(raw.cwd));
    case "search":
      return search(text(raw.pattern) ?? text(raw.query) ?? text(call.title), text(raw.path));
    default:
      return undefined;
  }
}

/** A finished ACP call: a command's exit and tail, or the diff an edit
 * attached only to its last update. */
export function acpToolResult(commandCalls: ReturnType<typeof createCommandCalls>, id: unknown, update: Fields): ToolResultFacts | undefined {
  const raw = fieldsOf(update.rawOutput);
  const exit = typeof raw?.exitCode === "number" ? raw.exitCode : typeof raw?.exit_code === "number" ? raw.exit_code : undefined;
  const command = commandCalls.result(id, text(raw?.output) ?? text(update.rawOutput) ?? update.content, update.status !== "failed");
  if (command) return exit === undefined ? command : { ...command, exitCode: exit };
  const edit = acpToolFacts({ ...update, kind: "edit" });
  return edit ? { facts: edit } : undefined;
}

/** pi's built-in tools. */
export function piToolFacts(name: string, args: unknown): ToolFacts | undefined {
  const f = fieldsOf(args) ?? {};
  switch (name) {
    case "read":
    case "ls":
      return read([text(f.path)]);
    case "edit": {
      const path = text(f.path);
      const before = text(f.oldText);
      const after = text(f.newText);
      return path && before !== undefined && after !== undefined ? editFacts(path, before, after) : undefined;
    }
    case "write":
      return saved(text(f.path), text(f.content));
    case "bash":
      return run(text(f.command));
    case "grep":
    case "find":
      return search(text(f.pattern), text(f.path));
    default:
      return undefined;
  }
}

/** Remembers which of a session's running calls are commands, so a result
 * (which names only the call id) can carry the command's exit and tail. */
export function createCommandCalls() {
  const ids = new Set<string>();
  return {
    started(id: unknown, facts: ToolFacts | undefined) {
      if (typeof id !== "string" || facts?.type !== "command") return;
      ids.add(id);
      // a call that never reports must not grow this forever
      if (ids.size > 200) ids.delete(ids.values().next().value!);
    },
    /** The command's result, or undefined when `id` is not a command. */
    result(id: unknown, content: unknown, ok: boolean): ToolResultFacts | undefined {
      if (typeof id !== "string" || !ids.delete(id)) return undefined;
      return shellResult(content, ok);
    },
  };
}
