// The right panel (UI-11): one panel beside a conversation, with tabs.
// Details, Library and Computer in both modes. Changes (SV-04) is the fourth
// in both, always in the strip (P4): in a thread with no project folder it
// says why it has nothing and how to get changes there. Terminal joins in Code mode (UI-41), so its slot and Cmd 5 are
// reserved here. The tab is part of the URL (?panel=details); the width is
// this device's preference.

export const PANEL_TABS = ["details", "library", "computer", "changes", "terminal"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The tabs a mode shows, in shortcut order. */
export function panelTabsFor(mode: "personal" | "code"): readonly PanelTab[] {
  return mode === "code" ? PANEL_TABS : PANEL_TABS.slice(0, 4);
}

export function isPanelTab(value: unknown): value is PanelTab {
  return PANEL_TABS.some((tab) => tab === value);
}

export const PANEL_PARAM = "panel";
export const DEFAULT_PANEL_TAB: PanelTab = "details";

/** Cmd Shift 1 to 5 (Ctrl Shift on Windows and Linux) open the panel on a
 * tab beside a bot's chat, open or not (P2): a chord of its own, so Cmd 1
 * to 9 always jump to bots. The digit is read from the key's position
 * (`code`), since Shift turns it into a symbol. Null when the key is not a
 * panel shortcut, no bot chat is on screen, or the tab is not in this mode. */
export function panelTabForShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  besideBot: boolean,
  mode: "personal" | "code" = "personal",
): PanelTab | null {
  if (!besideBot || !(event.metaKey || event.ctrlKey) || event.altKey || !event.shiftKey) return null;
  const digit = /^Digit([1-5])$/.exec(event.code)?.[1];
  if (!digit) return null;
  return panelTabsFor(mode)[Number(digit) - 1] ?? null;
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
