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

/** Cmd 1 to 5 (Ctrl on Windows and Linux) pick a tab while the panel is
 * open; with it closed the digits keep jumping to bots. Null when the key
 * is not a panel shortcut, or names a tab this mode does not show. */
export function panelTabForShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  panelOpen: boolean,
  mode: "personal" | "code" = "personal",
): PanelTab | null {
  if (!panelOpen || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return null;
  if (!/^[1-5]$/.test(event.key)) return null;
  return panelTabsFor(mode)[Number(event.key) - 1] ?? null;
}
