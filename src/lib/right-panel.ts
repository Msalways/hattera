// The right panel (UI-11): one panel beside a conversation, with tabs.
// Details, Library and Computer in both modes. Changes (SV-04) is the fourth
// in both, shown in the strip only when the thread works in a project folder
// (panelStripTabs); Cmd 4 opens it either way, and the tab then says why it
// has nothing. Terminal joins in Code mode (UI-41), so its slot and Cmd 5 are
// reserved here. The tab is part of the URL (?panel=details); the width is
// this device's preference.

export const PANEL_TABS = ["details", "library", "computer", "changes", "terminal"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The tabs a mode shows, in shortcut order. */
export function panelTabsFor(mode: "personal" | "code"): readonly PanelTab[] {
  return mode === "code" ? PANEL_TABS : PANEL_TABS.slice(0, 4);
}

/** The tabs the strip shows: Changes only for a thread whose folder is a
 * project folder, or while it is the open tab (Cmd 4, an edit's View), so
 * it can say why it is empty. */
export function panelStripTabs(mode: "personal" | "code", open: PanelTab, changesTracked: boolean): readonly PanelTab[] {
  return panelTabsFor(mode).filter((tab) => tab !== "changes" || changesTracked || open === "changes");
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
