// The right panel (UI-11): one panel beside a conversation, with tabs.
// Details, Library and Computer in both modes; Changes and Terminal join
// them in Code mode (UI-40, UI-41), so their slots are reserved here and
// Cmd 4 and Cmd 5 already point at them. The tab is part of the URL
// (?panel=details); the width is this device's preference.

export const PANEL_TABS = ["details", "library", "computer", "changes", "terminal"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The tabs a mode shows, in shortcut order. */
export function panelTabsFor(mode: "personal" | "code"): readonly PanelTab[] {
  return mode === "code" ? PANEL_TABS : PANEL_TABS.slice(0, 3);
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
