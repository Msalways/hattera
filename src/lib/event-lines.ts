// Event lines (UI-13): one quiet line per tool step, in plain words, read
// from the typed tool events (SV-02, shared/tool-events.ts). Pure: the row
// components draw what these return. A step with no typed event keeps
// today's tool row (src/components/ToolActivity.tsx).
import type { ToolEvent } from "../../shared/tool-events";
import { t } from "@/lib/i18n";

export interface EventLineText {
  /** "Read src/app.ts", "Ran pnpm test", "Edited total.ts". */
  text: string;
  /** An edit's line counts, drawn as +n -m. */
  counts?: { added: number; removed: number };
  /** How it ended when that is news: "1 of 12 failed", "failed", "stopped". */
  outcome?: string;
  tone: "quiet" | "danger";
}

const FIRST_LINE_CHARS = 120;

function firstLine(text: string): string {
  const line = text.split("\n").find((part) => part.trim())?.trim() ?? "";
  return line.length > FIRST_LINE_CHARS ? `${line.slice(0, FIRST_LINE_CHARS)}…` : line;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** "a.ts", "a.ts and b.ts", "a.ts and 3 more". */
function pathList(paths: readonly string[]): string {
  if (paths.length <= 1) return paths[0] ?? "";
  if (paths.length === 2) return t("eventLine.twoThings", { first: paths[0]!, second: paths[1]! });
  return t("eventLine.andMore", { first: paths[0]!, count: String(paths.length - 1) });
}

/** "1 of 12 failed" from a test runner's summary in the tail, else
 * "failed, exit 1" (or "failed" with no exit code). Null for a command that
 * did not fail. */
export function commandOutcome(event: ToolEvent & { type: "command" }): string | null {
  if (event.status !== "failed") return null;
  const text = [event.tail ?? "", ...(event.failureLines ?? [])].join("\n");
  const failed = /(\d+)\s+failed/i.exec(text);
  if (failed) {
    const passed = /(\d+)\s+passed/i.exec(text);
    const total = /(\d+)\s+total/i.exec(text) ?? /passed\s*\((\d+)\)/i.exec(text);
    const all = total ? Number(total[1]) : Number(failed[1]) + (passed ? Number(passed[1]) : 0);
    if (all >= Number(failed[1])) return t("eventLine.outcome.ofFailed", { failed: failed[1]!, total: String(all) });
  }
  return typeof event.exitCode === "number"
    ? t("eventLine.outcome.failedExit", { code: String(event.exitCode) })
    : t("eventLine.outcome.failed");
}

export function eventLine(event: ToolEvent): EventLineText {
  const running = event.status === "running";
  const failed = event.status === "failed";
  const outcome = event.status === "stopped" ? t("eventLine.outcome.stopped") : failed ? t("eventLine.outcome.failed") : undefined;
  const tone = failed ? "danger" : "quiet";
  switch (event.type) {
    case "read":
      return { text: t(running ? "eventLine.reading" : "eventLine.read", { target: pathList(event.paths) }), outcome, tone };
    case "edit":
      return {
        text: t(running ? "eventLine.editing" : "eventLine.edited", { target: event.otherPaths?.length ? pathList([event.path, ...event.otherPaths]) : event.path }),
        ...(running ? {} : { counts: { added: event.added, removed: event.removed } }),
        outcome,
        tone,
      };
    case "command":
      return {
        text: t(running ? "eventLine.running" : "eventLine.ran", { command: firstLine(event.command) }),
        outcome: commandOutcome(event) ?? outcome,
        tone,
      };
    case "search":
      return { text: t(running ? "eventLine.searching" : "eventLine.searched", { query: firstLine(event.query) }), outcome, tone };
    case "helper":
      return { text: t("eventLine.helper", { agent: event.agent?.trim() || t("eventLine.helperName"), task: firstLine(event.task) }), tone };
    case "file_saved":
      return { text: t("eventLine.saved", { name: baseName(event.path) }), outcome, tone };
  }
}

/** How the step was allowed, as the line's last words, or null when there
 * is nothing to say: a read or search needs no allowing, Ask and Auto-accept
 * edits ask before a command (an answer then says who allowed it), and a
 * step that never ran or failed to change anything was not let do anything. */
export function allowedLabel(event: ToolEvent): string | null {
  const allowed = event.allowedBy;
  if (!allowed || event.status === "stopped") return null;
  if (event.status === "failed" && event.type !== "command") return null;
  if (allowed.by === "answer") {
    switch (allowed.source) {
      case "user": return t("eventLine.allowed.youApproved");
      case "auto": return t("eventLine.allowed.review");
      case "peer": return t("eventLine.allowed.teammate");
      case "system": return t("eventLine.allowed.rule");
    }
  }
  if (event.type === "read" || event.type === "search") return null;
  const mode = allowed.mode;
  if (mode === "custom") return t("eventLine.allowed.config");
  if (event.type === "edit" || event.type === "file_saved") {
    return mode === "edits" || mode === "auto" || mode === "full" ? t("eventLine.allowed.autoAccepted") : null;
  }
  if (mode === "auto") return t("eventLine.allowed.review");
  if (mode === "full") return t("eventLine.allowed.withoutAsking");
  return null;
}

/** A system note the engine wrote in its own technical words, as one short
 * plain line with the original kept for details. Null for a note that is
 * already plain. */
export function systemNote(text: string): { short: string; detail: string } | null {
  if (/could not reopen this conversation's session/i.test(text)) return { short: t("eventLine.note.freshSession"), detail: text };
  return null;
}
