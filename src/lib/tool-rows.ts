// Inline tool rows (UX-10 S4): what one tool call reads as inside the turn.
// Pure and engine-agnostic: it reads a stored tool message and nothing else.
import type { Message } from "@/state/store";
import { isStatusActivity } from "@/lib/activity-runs";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { failedTurnCause } from "../../shared/failed-turn";
import { lineDiff } from "../../shared/line-diff";
import { planItems } from "@/lib/todo-plan";

type Tool = NonNullable<Message["tool"]>;

export type ToolRowStatus = "running" | "done" | "failed" | "cancelled" | "incomplete" | "unknown";
export type ToolKind = "read" | "edit" | "other";

/** The tool's own name without an MCP server prefix (`mcp__fs__read_file`). */
function bareName(name: string): string {
  const parts = name.split("__");
  return (parts[parts.length - 1] ?? name).trim();
}

const READ_NAMES = /^(read|read_file|readfile|view|view_file|open_file|cat)$/i;
const EDIT_NAMES = /^(edit|multiedit|write|write_file|writefile|str_replace|str_replace_editor|apply_patch|patch|notebookedit|replace)$/i;

export function toolKind(name: string): ToolKind {
  const bare = bareName(name);
  if (READ_NAMES.test(bare)) return "read";
  if (EDIT_NAMES.test(bare)) return "edit";
  return "other";
}

/**
 * What is known about the turn that owns a call that has no result yet:
 *  - `active`: the turn is still going, so the call may still finish;
 *  - `cancelled`: the turn was stopped (a stop row of that turn confirms it);
 *  - `unknown`: the turn is over, or its history is incomplete, and nothing
 *    says why the call never reported.
 */
export type ToolTurnState = "active" | "cancelled" | "unknown";

/**
 * A call with a result is `done` or `failed`. One without is `running` while
 * its own turn is, `cancelled` only when that turn was confirmed stopped, and
 * otherwise `incomplete`: a missing result does not prove a cancellation (a
 * disconnect, a failed turn or partial history leave it the same way), so it
 * is never left looking live, never called done, and never claimed cancelled.
 * A call a restart cut off is `unknown`: it may have been carried out or not.
 * A bare boolean is `active` (true) or `unknown` (false).
 */
export function toolStatus(tool: Tool, turn: ToolTurnState | boolean): ToolRowStatus {
  if (tool.ok === true) return "done";
  if (tool.outcomeUnknown) return "unknown";
  if (tool.ok === false) return "failed";
  const state: ToolTurnState = turn === true ? "active" : turn === false ? "unknown" : turn;
  return state === "active" ? "running" : state === "cancelled" ? "cancelled" : "incomplete";
}

/** The one field of a JSON tool input that names what the call acts on. */
const TARGET_FIELDS = ["file_path", "path", "command", "pattern", "query", "url"] as const;
function inputTarget(input: string | undefined): string {
  if (!input?.trimStart().startsWith("{")) return "";
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    for (const field of TARGET_FIELDS) {
      const value = parsed[field];
      if (typeof value === "string" && value.trim()) return value.trim().split(String.fromCharCode(10))[0]!.slice(0, 240);
    }
  } catch { /* not JSON: fall through to the first line */ }
  return "";
}

/** What the call acted on: the recorded one-line summary, else the first
 * line of the input. Empty when neither says anything beyond the name. */
export function toolTarget(tool: Tool): string {
  const summary = tool.summary?.trim();
  if (summary && summary !== tool.name) return summary;
  const fromJson = inputTarget(tool.input);
  if (fromJson) return fromJson;
  const first = tool.input?.split("\n").find((line) => line.trim())?.trim();
  return first && first !== tool.name ? first.slice(0, 240) : "";
}

/** A unified diff inside the call's own recorded text, or null. Never built
 * from anything but what the call produced. */
export function toolDiff(tool: Tool): string[] | null {
  for (const text of [tool.output, tool.input]) {
    if (!text) continue;
    const lines = text.split("\n");
    const start = lines.findIndex((line, i) => line.startsWith("@@") || (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")));
    if (start < 0) continue;
    const diff = lines.slice(start);
    if (diff.some((line) => /^[+-][^+-]/.test(line) || /^[+-]$/.test(line))) return diff;
  }
  return null;
}

/** The before and after text pairs an edit call's own JSON input names: one
 * replacement (`old_string`/`new_string`, or `old_str`/`new_str`) or a list
 * of them under `edits`. Null when the input is not that shape, including a
 * preview cut short so it no longer parses. */
function inputReplacements(input: string | undefined): Array<[string, string]> | null {
  if (!input?.trimStart().startsWith("{")) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(input); } catch { return null; }
  const pair = (value: unknown): [string, string] | null => {
    if (!value || typeof value !== "object") return null;
    const fields = value as Record<string, unknown>;
    const before = fields.old_string ?? fields.old_str;
    const after = fields.new_string ?? fields.new_str;
    return typeof before === "string" && typeof after === "string" ? [before, after] : null;
  };
  const one = pair(parsed);
  if (one) return [one];
  const edits = (parsed as Record<string, unknown>).edits;
  if (!Array.isArray(edits)) return null;
  const pairs = edits.map(pair);
  return pairs.length && pairs.every((value) => value !== null) ? pairs as Array<[string, string]> : null;
}

/** What an edit call changed, as lines marked " ", "-" and "+", with the
 * counts for its collapsed line. Read from a unified diff the call recorded,
 * else from the before and after text its own input names. Null when the
 * call recorded neither, so the row says the diff is unavailable rather than
 * guessing. */
export function toolEditDiff(tool: Tool): { lines: string[]; added: number; removed: number } | null {
  const recorded = toolDiff(tool);
  const pairs = recorded ? null : inputReplacements(tool.input);
  const lines = recorded ?? pairs?.flatMap(([before, after], index) => [...(index ? ["@@"] : []), ...lineDiff(before, after)]) ?? null;
  if (!lines?.length) return null;
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { lines, added, removed };
}

export type ToolSegment =
  | { kind: "row"; message: Message }
  | { kind: "group"; id: string; messages: Message[] };

/** Only adjacent, same-kind (Read), finished and successful calls fold. A
 * failed, cancelled or still-running call is never part of a group, and a
 * group never spans anything else, so event order is unchanged. */
export function segmentToolRun(messages: readonly Message[], turnActive: boolean): ToolSegment[] {
  const segments: ToolSegment[] = [];
  let run: Message[] = [];
  const flush = () => {
    if (run.length > 1) segments.push({ kind: "group", id: `reads:${run[0]!.id}`, messages: run });
    else for (const message of run) segments.push({ kind: "row", message });
    run = [];
  };
  for (const message of messages) {
    const tool = message.tool;
    const groupable = !!tool && toolKind(tool.name) === "read" && toolStatus(tool, turnActive) === "done";
    if (groupable) {
      run.push(message);
      continue;
    }
    flush();
    segments.push({ kind: "row", message });
  }
  flush();
  return segments;
}

/** A user row that starts a new request. One sent INTO a running turn
 * (`steered`) or folded into it by a peer (`aside`) belongs to that turn. */
function startsTurn(message: Message): boolean {
  return message.role === "user" && !message.steered && !message.aside;
}

/**
 * The turn each message belongs to, as an index (messages of no turn are not
 * listed). A turn is the provider turn that produced a message (`turnId`); a
 * request row that starts a new turn closes the previous one. Where a stored
 * message has no `turnId` (older history) it joins the stretch after the last
 * request row, and a steered or aside user row never ends that stretch. When
 * a message names the same `turnId` the stretch was already carrying, it stays
 * in it even if a request row sits between (the row was not a new turn). When
 * it names a different explicit `turnId` it starts a new turn even with no
 * request row in between (a continuation produces a second provider turn after
 * one stored prompt).
 */
function turnIndexes(messages: readonly Message[]): Array<number | undefined> {
  const turns: Array<number | undefined> = [];
  let index = -1;
  let turnId: string | undefined;
  let closed = true;
  for (const message of messages) {
    if (message.role === "user") {
      if (startsTurn(message)) closed = true;
      turns.push(undefined);
      continue;
    }
    const newExplicitTurn = message.turnId !== undefined && turnId !== undefined && message.turnId !== turnId;
    if (newExplicitTurn || (closed && !(message.turnId !== undefined && message.turnId === turnId))) {
      index += 1;
      turnId = undefined;
    }
    closed = false;
    if (message.turnId !== undefined) turnId = message.turnId;
    turns.push(index);
  }
  return turns;
}

/** A tool row the turn header counts: not a bot-to-bot chip, a status line or a failed turn. */
function countedTool(message: Message): boolean {
  if (message.kind !== "activity" || !message.tool || message.comm || message.threadRef || message.dataResult) return false;
  // the engine's task list is drawn as a checklist, not counted as a step
  if (planItems(message)) return false;
  return !isStatusActivity(message) && failedTurnCause(message.tool.name) === null;
}

/** Tool counts per turn, keyed by the turn's first row: the header sits at the
 * top of the turn (contract item 1), not above its first tool. Counted by turn
 * identity (see `turnIndexes`), so a steered message in the middle of one turn
 * does not make a second header. A turn with no counted tool has no entry. */
export function toolCountsByTurn(messages: readonly Message[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [head, steps] of toolTurns(messages).steps) counts.set(head, steps.count);
  return counts;
}

/** What a turn's step summary says: how many counted tools, how many failed. */
export type TurnSteps = { count: number; failed: number };

/**
 * The turns that used tools, keyed by the turn's first row (as
 * `toolCountsByTurn`), with their failed count; and, for every message of
 * such a turn, the head it belongs to. The quiet transcript folds a turn's
 * finished steps behind its head and needs to know which turn a row is in.
 */
export function toolTurns(messages: readonly Message[]): { steps: Map<string, TurnSteps>; headOf: Map<string, string> } {
  const turns = turnIndexes(messages);
  const headOfTurn = new Map<number, string>();
  const tools = new Map<number, TurnSteps>();
  messages.forEach((message, i) => {
    const turn = turns[i];
    if (turn === undefined) return;
    if (!headOfTurn.has(turn)) headOfTurn.set(turn, message.id);
    if (!countedTool(message)) return;
    const steps = tools.get(turn) ?? { count: 0, failed: 0 };
    steps.count += 1;
    if (message.tool!.ok === false && !message.tool!.outcomeUnknown) steps.failed += 1;
    tools.set(turn, steps);
  });
  const steps = new Map<string, TurnSteps>();
  for (const [turn, value] of tools) steps.set(headOfTurn.get(turn)!, value);
  const headOf = new Map<string, string>();
  messages.forEach((message, i) => {
    const turn = turns[i];
    if (turn !== undefined && tools.has(turn)) headOf.set(message.id, headOfTurn.get(turn)!);
  });
  return { steps, headOf };
}

/** Digest rows whose turn already shows its tool count in the turn header.
 * The digest would say the same thing again ("Did N tool calls"), so one
 * activity anchor stays per turn; a digest with no header above it (an older
 * conversation with no tool rows) still shows. */
export function digestsCoveredByHeader(messages: readonly Message[]): Set<string> {
  const covered = new Set<string>();
  const turns = turnIndexes(messages);
  const counted = new Set<number>();
  messages.forEach((message, i) => {
    const turn = turns[i];
    if (turn === undefined) return;
    if (message.kind === "digest") {
      if (counted.has(turn)) covered.add(message.id);
      return;
    }
    if (countedTool(message)) counted.add(turn);
  });
  return covered;
}

/**
 * What each unfinished call can be said about, by its own turn. Only the
 * newest turn can be active, and only while the chat is busy; a call is
 * confirmed `cancelled` only when a stop row of the same turn follows it;
 * anything else with no result stays `unknown`. A call that has its result is
 * not listed.
 */
export function toolTurnStates(messages: readonly Message[], busy: boolean): Map<string, ToolTurnState> {
  const states = new Map<string, ToolTurnState>();
  const turns = turnIndexes(messages);
  const newest = turns.reduce<number>((max, turn) => (turn !== undefined && turn > max ? turn : max), -1);
  const stoppedAfter = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    const turn = turns[i];
    if (turn === undefined) continue;
    if (message.tool && message.kind === "activity" && message.tool.ok === undefined) {
      states.set(message.id, busy && turn === newest ? "active" : stoppedAfter.has(turn) ? "cancelled" : "unknown");
    }
    if (isCancelledTranscriptRow(message)) stoppedAfter.add(turn);
  }
  return states;
}

/** Under this a call's time reads as noise, and a whole-second label would
 * say "0s" for it, so no duration is shown below one second. */
export const MIN_SHOWN_DURATION_MS = 1000;

/** The duration to show for a finished call, or null when it is unmeasured or
 * too short to mean anything. */
export function shownDurationMs(durationMs: number | undefined): number | null {
  return durationMs === undefined || !Number.isFinite(durationMs) || durationMs < MIN_SHOWN_DURATION_MS ? null : durationMs;
}
