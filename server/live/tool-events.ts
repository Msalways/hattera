// Structured tool events (SV-02). Drivers read their engine's native call
// into ToolFacts with the builders here (server/drivers/tool-facts.ts), which
// bound and redact what they keep, because the runtime event carrying them
// is also written to the thread's event log. createToolEvents then folds a
// call's start, the answer that let it run and its result into one ToolEvent
// per step, and hands each version to `emit` for a `tool.event` frame.
//
// A call no driver maps carries no facts and makes no ToolEvent: its
// transcript row (server/tool-summary.ts) is what the UI shows, as before.
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { lineDiff } from "../../shared/line-diff.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { ToolAllowedBy, ToolEvent, ToolFacts, ToolHunk, ToolResultFacts } from "../../shared/tool-events.ts";

/** Bounds on what one event carries. Counts (+n -m) are always whole. */
export const TOOL_EVENT_LIMITS = {
  hunks: 8,
  hunkLines: 40,
  lineChars: 300,
  context: 3,
  tailLines: 20,
  tailChars: 2_000,
  failureLines: 10,
  textChars: 500,
  paths: 20,
} as const;

/** Redacted first, then cut, so a credential is never halved past the
 * shapes redaction knows (as server/tool-summary.ts does). */
export function boundText(text: string, max: number = TOOL_EVENT_LIMITS.textChars): string {
  const safe = redactSecretsInText(text);
  return safe.length > max ? `${safe.slice(0, max)}…` : safe;
}

/** Group a marked line diff (" ", "-", "+") into hunks with a few lines of
 * context. `oldStart`/`newStart` are given when the caller knows where the
 * first line sits in the file. */
export function hunksFrom(diff: readonly string[], starts?: { oldStart: number; newStart: number }): { hunks: ToolHunk[]; added: number; removed: number; cut: boolean } {
  const { context, hunks: maxHunks, hunkLines, lineChars } = TOOL_EVENT_LIMITS;
  let added = 0;
  let removed = 0;
  const changed: number[] = [];
  diff.forEach((line, index) => {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
    else return;
    changed.push(index);
  });
  // windows of [from, to) around each change, merged when they touch
  const windows: Array<[number, number]> = [];
  for (const index of changed) {
    const from = Math.max(0, index - context);
    const to = Math.min(diff.length, index + context + 1);
    const last = windows.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else windows.push([from, to]);
  }
  let cut = windows.length > maxHunks;
  const hunks = windows.slice(0, maxHunks).map(([from, to]) => {
    let oldLine = 0;
    let newLine = 0;
    for (const line of diff.slice(0, from)) {
      if (!line.startsWith("+")) oldLine++;
      if (!line.startsWith("-")) newLine++;
    }
    const lines = diff.slice(from, to);
    if (lines.length > hunkLines) cut = true;
    return {
      ...(starts ? { oldStart: starts.oldStart + oldLine, newStart: starts.newStart + newLine } : {}),
      lines: lines.slice(0, hunkLines).map((line) => boundText(line, lineChars)),
    };
  });
  return { hunks, added, removed, cut };
}

/** An edit known as the text before and after (a snippet or a whole file). */
export function editFacts(path: string, before: string, after: string, starts?: { oldStart: number; newStart: number }): ToolFacts & { type: "edit" } {
  return editFromDiff(path, lineDiff(before, after), starts);
}

function editFromDiff(path: string, diff: readonly string[], starts?: { oldStart: number; newStart: number }): ToolFacts & { type: "edit" } {
  const { hunks, added, removed, cut } = hunksFrom(diff, starts);
  return { type: "edit", path: boundText(path), added, removed, hunks, ...(cut ? { hunksCut: true } : {}) };
}

/** Several edits of one file (a multi-edit call): counts summed, hunks joined. */
export function mergeEdits(path: string, edits: ReadonlyArray<ToolFacts & { type: "edit" }>): ToolFacts & { type: "edit" } {
  const hunks = edits.flatMap((edit) => edit.hunks);
  const cut = hunks.length > TOOL_EVENT_LIMITS.hunks || edits.some((edit) => edit.hunksCut);
  return {
    type: "edit", path: boundText(path),
    added: edits.reduce((sum, edit) => sum + edit.added, 0),
    removed: edits.reduce((sum, edit) => sum + edit.removed, 0),
    hunks: hunks.slice(0, TOOL_EVENT_LIMITS.hunks),
    ...(cut ? { hunksCut: true } : {}),
  };
}

/** A unified diff (`@@ -a,b +c,d @@` sections), as Codex reports a change. */
export function unifiedDiffFacts(path: string, diff: string): ToolFacts & { type: "edit" } {
  const sections: Array<{ starts: { oldStart: number; newStart: number }; lines: string[] }> = [];
  for (const line of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) sections.push({ starts: { oldStart: Number(header[1]), newStart: Number(header[2]) }, lines: [] });
    else if (sections.length && /^[ +-]/.test(line) && !line.startsWith("+++") && !line.startsWith("---")) sections.at(-1)!.lines.push(line);
  }
  // A new file's content comes without a header: every line is added.
  if (!sections.length) return editFromDiff(path, diff === "" ? [] : diff.replace(/\n$/, "").split("\n").map((line) => `+${line}`), { oldStart: 0, newStart: 1 });
  const edits = sections.map((section) => editFromDiff(path, section.lines, section.starts));
  return mergeEdits(path, edits);
}

const FAILURE_LINE = /\b(FAIL(?:ED|URE)?|ERROR|Error|error|failed|failing|panic|Traceback|Exception)\b|✗|✖|×/;

/** What a finished command leaves on its event: the exit code, the last
 * lines, and the lines that name a failure. */
export function commandResult(output: string | undefined, exitCode: number | null | undefined): ToolResultFacts {
  const { tailLines, tailChars, failureLines, lineChars } = TOOL_EVENT_LIMITS;
  const lines = redactSecretsInText(output ?? "").replace(/\s+$/, "").split("\n");
  let tail = lines.slice(-tailLines).join("\n");
  if (tail.length > tailChars) tail = tail.slice(-tailChars);
  const failures = lines.filter((line) => FAILURE_LINE.test(line)).slice(0, failureLines).map((line) => boundText(line.trim(), lineChars));
  return {
    exitCode: exitCode ?? null,
    ...(tail ? { tail } : {}),
    ...(failures.length ? { failureLines: failures } : {}),
  };
}

/** The text a tool result carries: a string, or MCP-style content blocks. */
export function resultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.flatMap((block) =>
    block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : []);
  return texts.length ? texts.join("\n") : undefined;
}

/** Every text an event carries, redacted again where it leaves: the last
 * guard, whatever a driver did. */
export function redactToolEvent(event: ToolEvent): ToolEvent {
  const walk = (value: unknown): unknown =>
    typeof value === "string" ? redactSecretsInText(value)
      : Array.isArray(value) ? value.map(walk)
        : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child)]))
          : value;
  return walk(event) as ToolEvent;
}

interface Step {
  facts: ToolFacts;
  turnId?: string;
  startedAt: number;
  answer?: ToolAllowedBy;
}

export interface ToolEventDeps {
  /** A tool.event frame, for the bot that ran the step in that thread. */
  emit(botId: string, threadId: string, event: ToolEvent): void;
  /** The bot running turns in a thread (a room thread: its current speaker). */
  botFor(threadId: string): string | undefined;
  /** That bot's permission mode for the thread, when known. */
  modeFor(threadId: string): ApprovalMode | undefined;
  now?: () => number;
}

export function createToolEvents(deps: ToolEventDeps) {
  const now = deps.now ?? Date.now;
  const steps = new Map<string, Map<string, Step>>();
  /** An allow that came before its call started (the engine asked first). */
  const earlyAnswer = new Map<string, ToolAllowedBy>();

  const send = (threadId: string, id: string, step: Step, done?: { ok: boolean; result?: ToolResultFacts; stopped?: boolean }): ToolEvent | undefined => {
    const botId = deps.botFor(threadId);
    if (!botId) return undefined;
    const mode = deps.modeFor(threadId);
    const { facts: finalFacts, ...result } = done?.result ?? {};
    const event = redactToolEvent({
      ...(finalFacts ?? step.facts),
      id,
      ...(step.turnId ? { turnId: step.turnId } : {}),
      status: !done ? "running" : done.stopped ? "stopped" : done.ok ? "done" : "failed",
      startedAt: step.startedAt,
      ...(done ? { durationMs: Math.max(0, now() - step.startedAt) } : {}),
      ...(step.answer ? { allowedBy: step.answer } : mode ? { allowedBy: { by: "mode", mode } } : {}),
      ...result,
    } as ToolEvent);
    deps.emit(botId, threadId, event);
    return event;
  };

  return {
    /** Fold one runtime event; returns the ToolEvent it produced, if any. */
    handle(event: RuntimeEvent): ToolEvent | undefined {
      const { threadId } = event;
      switch (event.type) {
        case "item.started": {
          if (event.itemType !== "tool" || !event.tool || !event.itemId) return undefined;
          const step: Step = { facts: event.tool, startedAt: now(), ...(event.turnId ? { turnId: event.turnId } : {}) };
          const early = earlyAnswer.get(threadId);
          if (early) {
            step.answer = early;
            earlyAnswer.delete(threadId);
          }
          let thread = steps.get(threadId);
          if (!thread) steps.set(threadId, (thread = new Map()));
          thread.set(event.itemId, step);
          return send(threadId, event.itemId, step);
        }
        case "request.resolved": {
          if (event.behavior !== "allow" || event.source === "timeout" || event.source === "unavailable") return undefined;
          const answer: ToolAllowedBy = { by: "answer", source: event.source };
          // The newest running step still waiting on an answer is the one
          // this answer let run; the engines give an ask no link to its call.
          const waiting = [...(steps.get(threadId)?.values() ?? [])].reverse().find((step) => !step.answer);
          if (waiting) waiting.answer = answer;
          else earlyAnswer.set(threadId, answer);
          return undefined;
        }
        case "item.completed": {
          if (event.itemType !== "tool" || !event.itemId) return undefined;
          const thread = steps.get(threadId);
          const step = thread?.get(event.itemId);
          if (!thread || !step) return undefined;
          thread.delete(event.itemId);
          return send(threadId, event.itemId, step, { ok: event.ok, result: event.result });
        }
        case "turn.completed":
        case "session.exited": {
          // A step that never reported a result ended with its turn.
          const thread = steps.get(threadId);
          steps.delete(threadId);
          earlyAnswer.delete(threadId);
          let last: ToolEvent | undefined;
          for (const [id, step] of thread ?? []) last = send(threadId, id, step, { ok: false, stopped: true }) ?? last;
          return last;
        }
        default:
          return undefined;
      }
    },
  };
}

/** A runtime event as the `runtime` frame and the inspector show it. The
 * typed facts travel in their own `tool.event` frame, and a command's exact
 * input and a file tool's whole paths are matching metadata for grants and
 * the lead review (the event bus's persistence redactor does not scrub the
 * live event), so none of them rides here. */
export function publicRuntimeEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.type === "request.opened" && (event.command || event.paths)) return { ...event, command: undefined, paths: undefined };
  if (event.type === "item.started" && event.tool) return { ...event, tool: undefined };
  if (event.type === "item.completed" && event.itemType === "tool" && event.result) return { ...event, result: undefined };
  return event;
}
