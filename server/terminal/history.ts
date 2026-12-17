// The terminal's shared history (SV-05): the commands agents ran in a
// folder, taken from their structured tool events (SV-02) once each call
// finished, so the owner's terminal in a workspace shows what the bots ran
// there beside their own shell. Per folder, newest kept, in memory only (a
// restart starts it empty; the phase 3 RunEvent log makes it durable). The
// events' text was bounded and redacted by pattern when they were made
// (server/live/tool-events.ts), and the owner alone reads this.
import type { TerminalHistoryEntry } from "../../shared/api/terminal.ts";
import type { ToolEvent } from "../../shared/tool-events.ts";

export const HISTORY_PER_FOLDER = 200;

export function createTerminalHistory(options: { perFolder?: number } = {}) {
  const max = options.perFolder ?? HISTORY_PER_FOLDER;
  const byFolder = new Map<string, TerminalHistoryEntry[]>();
  const seen = new Map<string, Set<string>>();
  return {
    /** A finished command tool event of `botId` in `threadId`, run in `folder`. */
    record(folder: string, botId: string, threadId: string, event: ToolEvent): boolean {
      if (event.type !== "command" || event.status === "running") return false;
      const ids = seen.get(folder) ?? new Set<string>();
      const key = `${threadId}:${event.id}`;
      if (ids.has(key)) return false;
      ids.add(key);
      seen.set(folder, ids);
      const entries = byFolder.get(folder) ?? [];
      entries.push({
        by: { kind: "bot", botId, threadId },
        command: event.command,
        exitCode: event.exitCode ?? null,
        ...(event.tail ? { tail: event.tail } : {}),
        ...(event.failureLines?.length ? { failureLines: event.failureLines } : {}),
        at: event.startedAt,
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      });
      while (entries.length > max) entries.shift();
      if (ids.size > max * 2) seen.set(folder, new Set([...ids].slice(-max)));
      byFolder.set(folder, entries);
      return true;
    },
    /** Oldest first. */
    list(folder: string): TerminalHistoryEntry[] {
      return [...(byFolder.get(folder) ?? [])];
    },
  };
}

export type TerminalHistory = ReturnType<typeof createTerminalHistory>;
