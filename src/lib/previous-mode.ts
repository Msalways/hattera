// The permission mode a conversation had before it moved to Full access, so
// the Full access banner can offer "Switch back to <that mode>" (UI-12).
// A renderer preference only: the server keeps the mode itself. A choice made
// while storage is blocked still holds for this session.
import type { ApprovalMode } from "../../shared/approval-mode";

const KEY = "omb-mode-before-full";
const session = new Map<string, ApprovalMode>();

function read(): Record<string, ApprovalMode> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, ApprovalMode> : {};
  } catch {
    return {};
  }
}

/** Note the mode a thread is leaving for Full access. Full itself is never
 * kept: Switch back must lead somewhere else. */
export function rememberModeBeforeFull(threadId: string, mode: ApprovalMode): void {
  if (mode === "full" || !threadId) return;
  session.set(threadId, mode);
  try {
    // Bounded: the newest 200 threads are plenty for a banner.
    const entries = Object.entries({ ...read(), [threadId]: mode }).slice(-200);
    globalThis.localStorage?.setItem(KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* the session copy above still answers */ }
}

/** The mode Switch back restores: the one remembered for this thread when the
 * bot's engine still offers it, else Ask, the mode that asks for everything. */
export function previousModeFor(threadId: string, offered: readonly ApprovalMode[]): ApprovalMode {
  const remembered = session.get(threadId) ?? read()[threadId];
  return remembered && remembered !== "full" && offered.includes(remembered) ? remembered : "ask";
}
