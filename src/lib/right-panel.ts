// The right panel (UI-11): one panel beside a conversation, with tabs.
// Details, Library and Computer in both modes. Changes (SV-04) is the fourth
// in both, always in the strip (P4): in a thread with no project folder it
// says why it has nothing and how to get changes there. Terminal (K4, UI-41)
// is the fifth, in Code mode only: a thread that works in a project folder
// (threadPanelMode). Helpers, what the bot had looked up for it, is the last
// and in every chat. The tab is part of the URL (?panel=details); the width
// is this device's preference.

import type { WorkMode } from "../../shared/shows-in";

export const PANEL_TABS = ["details", "library", "computer", "changes", "terminal", "helpers"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The tabs a chat shows, in shortcut order. `mode` is the thread's own
 * (threadPanelMode); `workMode` is the app's Personal / Code switch (UI-21):
 * in Personal, Changes and Terminal are hidden whatever the thread is. */
export function panelTabsFor(mode: "personal" | "code", workMode: WorkMode = "code"): readonly PanelTab[] {
  return PANEL_TABS.filter((tab) => (tab === "changes" ? workMode === "code" : tab === "terminal" ? workMode === "code" && mode === "code" : true));
}

/** A thread is in Code mode when it works in a project folder: Changes
 * lists it (tracked) or it is a folder snapshots skip (home, Desktop,
 * Documents, Downloads). A thread working in its own private folder, or a
 * room, is a Personal one. Until Changes has answered, Personal. */
export function threadPanelMode(changes: { tracked: boolean; reason?: string } | null): "personal" | "code" {
  if (!changes) return "personal";
  return changes.tracked || changes.reason === "protected_folder" ? "code" : "personal";
}

export function isPanelTab(value: unknown): value is PanelTab {
  return PANEL_TABS.some((tab) => tab === value);
}

export const PANEL_PARAM = "panel";
export const DEFAULT_PANEL_TAB: PanelTab = "details";

/** Cmd Shift 1 to 6 (Ctrl Shift on Windows and Linux) open the panel on a
 * tab beside a bot's chat, open or not (P2): a chord of its own, so Cmd 1
 * to 9 always jump to bots. The digit is read from the key's position
 * (`code`), since Shift turns it into a symbol, and each tab keeps its own
 * in every mode. Null when the key is not a
 * panel shortcut, no bot chat is on screen, or the tab is not in this mode. */
export function panelTabForShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  besideBot: boolean,
  mode: "personal" | "code" = "personal",
  workMode: WorkMode = "code",
): PanelTab | null {
  if (!besideBot || !(event.metaKey || event.ctrlKey) || event.altKey || !event.shiftKey) return null;
  const digit = /^Digit([1-6])$/.exec(event.code)?.[1];
  const tab = PANEL_TABS[Number(digit) - 1];
  return tab && panelTabsFor(mode, workMode).includes(tab) ? tab : null;
}

type ShortcutKey = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "defaultPrevented" | "isComposing">;

/** P1: ⌘\ (Ctrl+\ elsewhere) shows or hides the panel, from anywhere in a
 * chat, the message box included. `code` keeps it on the physical key for
 * layouts where "\" needs another modifier. */
export function isPanelToggleShortcut(event: ShortcutKey): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return false;
  if (!(event.metaKey || event.ctrlKey)) return false;
  return event.key === "\\" || event.code === "Backslash";
}

/** K4: Ctrl+` (on every system, macOS included, where Cmd+` already cycles
 * windows) shows or hides the Terminal tab. Read from the key's position
 * (`code`), so it works on layouts where ` needs another key. */
export function isTerminalToggleShortcut(event: ShortcutKey): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || event.metaKey) return false;
  return event.ctrlKey && event.code === "Backquote";
}

/** What Ctrl+` does: open the panel on Terminal, or close it when Terminal
 * is what it shows. Null where there is no terminal (not beside a bot's
 * chat, or a Personal thread). */
export function terminalToggle(open: boolean, tab: PanelTab, besideBot: boolean, mode: "personal" | "code", workMode: WorkMode = "code"): { open: true; tab: "terminal" } | { open: false } | null {
  if (!besideBot || mode !== "code" || workMode !== "code") return null;
  return open && tab === "terminal" ? { open: false } : { open: true, tab: "terminal" };
}

/** P1: Esc closes the panel where it covers the chat, as it closes any
 * other drawer. A key something inside already used (a field clearing its
 * search, a menu closing), or one meant for a dialog on top, is left alone.
 * Beside the chat (a column) the panel is not in the way, so Esc there keeps
 * its message box meaning (stop the turn) instead. */
export function closesOverlayPanel(event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing">, overlay: boolean, target: EventTarget | null): boolean {
  if (!overlay || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return false;
  const element = target as { closest?: (selector: string) => unknown } | null;
  return !element?.closest?.('[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"]');
}
