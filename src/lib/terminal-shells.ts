// The Terminal tab's shells, one per chat in this window, kept while their
// chat stays open. The tab is only a view: switching to another tab, closing
// the panel or opening Changes from "Show the fix" takes the view away and
// leaves the shell running; coming back shows it as it was. The shell ends
// when its chat closes (another chat opened, or the app view goes away),
// when the page goes away (the browser closes the socket), and on the
// server's own rules (idle, too many, sign-out, shutdown,
// server/terminal/sessions.ts).
//
// This registry holds no terminal code, so the app shell can end shells
// without loading the terminal emulator; the shell itself lives in the
// Terminal tab's chunk (src/components/right-panel/terminal-shell.ts).
import { useEffect } from "react";

export interface LiveShell {
  /** End the shell: close its socket (the server ends the process group)
   * and drop its screen. */
  end(): void;
}

const shells = new Map<string, LiveShell>();

/** The live shell of a chat in this window, if any. */
export function liveShell(threadId: string): LiveShell | undefined {
  return shells.get(threadId);
}

export function keepShell(threadId: string, shell: LiveShell): void {
  const previous = shells.get(threadId);
  if (previous && previous !== shell) previous.end();
  shells.set(threadId, shell);
}

/** Called by a shell as it ends; a newer shell of the chat stays. */
export function forgetShell(threadId: string, shell: LiveShell): void {
  if (shells.get(threadId) === shell) shells.delete(threadId);
}

export function endShell(threadId: string): void {
  shells.get(threadId)?.end();
}

/** End every shell but the open chat's (null: no chat is open). */
export function endShellsExcept(threadId: string | null): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const [id, shell] of shells) if (id !== threadId) shell.end();
}

/** Ties the shells to the open chat: when another chat opens, or no chat
 * is open, the other chats' shells end. */
export function useChatShells(openThreadId: string | null): void {
  useEffect(() => { endShellsExcept(openThreadId); }, [openThreadId]);
  useEffect(() => () => endShellsExcept(null), []);
}
