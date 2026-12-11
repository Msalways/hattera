// Structured tool events (SV-02): what one step of a turn did, typed, so the
// UI can say "Edited total.ts +1 -1" or "Ran pnpm test, exit 1" instead of a
// JSON preview. Drivers map their native tool calls into ToolFacts
// (server/drivers/tool-facts.ts); server/live/tool-events.ts folds a call and
// its result into one ToolEvent and sends it as a `tool.event` frame. A tool
// no driver maps has no ToolEvent: its transcript row is the whole story.
//
// Every text field is bounded and redacted by pattern on the server before it
// leaves the host. The shapes are plain data, so the phase 3 RunEvent log can
// store them as they are.
import type { ApprovalMode } from "./approval-mode.ts";

export const TOOL_EVENT_TYPES = ["read", "edit", "command", "search", "helper", "file_saved"] as const;
export type ToolEventType = (typeof TOOL_EVENT_TYPES)[number];

/** One run of changed lines with its context. Each line keeps its marker:
 * " " context, "-" removed, "+" added. Starts are 1-based when the engine
 * said where the hunk sits in the file, absent when only the snippet is known. */
export interface ToolHunk {
  oldStart?: number;
  newStart?: number;
  lines: string[];
}

/** What a call is about, as the driver read it from the engine's own call. */
export type ToolFacts =
  | { type: "read"; paths: string[] }
  | {
    type: "edit";
    path: string;
    added: number;
    removed: number;
    hunks: ToolHunk[];
    /** More hunks or lines than an event carries: the counts are whole, the hunks are not. */
    hunksCut?: boolean;
    /** The same call changed these files too (an engine that edits several at once). */
    otherPaths?: string[];
  }
  | { type: "command"; command: string; cwd?: string }
  | { type: "search"; query: string; path?: string }
  /** A helper run the bot started (a sub-agent). */
  | { type: "helper"; task: string; agent?: string }
  /** A whole file the bot wrote. */
  | { type: "file_saved"; path: string; lines: number };

/** What the engine reported when a call finished. */
export interface ToolResultFacts {
  /** A command's exit code; null when the engine did not say. */
  exitCode?: number | null;
  /** The last lines of a command's output. */
  tail?: string;
  /** Lines of the output that name a failure ("FAIL", "error"). */
  failureLines?: string[];
  /** Facts the engine only knew at the end (a diff it reports with the result). */
  facts?: ToolFacts;
}

/** Who let the step run: the bot's permission mode, or an answer to its ask. */
export type ToolAllowedBy =
  | { by: "mode"; mode: ApprovalMode }
  | { by: "answer"; source: "user" | "auto" | "peer" | "system" };

export type ToolEventStatus = "running" | "done" | "failed" | "stopped";

export type ToolEvent = ToolFacts & {
  /** The engine's id for the call: a later event with the same id replaces it. */
  id: string;
  turnId?: string;
  status: ToolEventStatus;
  /** Epoch ms the call started. */
  startedAt: number;
  durationMs?: number;
  allowedBy?: ToolAllowedBy;
  /** command only, once it finished */
  exitCode?: number | null;
  tail?: string;
  failureLines?: string[];
};
