/**
 * Keyboard shortcuts catalog and platform-specific key resolution.
 * Provides structured shortcut groups for navigation, chat, and workspace management.
 */
import type { LocaleKey } from "@/locales";
import { t } from "./i18n";
import type { SendKey } from "./send-key";

/** Single keyboard shortcut entry with descriptions and platform-specific keys. */
export interface ShortcutItem {
  /** Stable identifier for the shortcut. */
  id: string;
  /** What the shortcut does, as a locale key (F17): read it with t(). */
  labelKey: LocaleKey;
  /** Keys displayed on macOS (e.g. ["⌘", "K"]). */
  macKeys: string[];
  /** Keys displayed on Windows and Linux (e.g. ["Ctrl", "K"]). */
  winKeys: string[];
}

/** Group of related shortcuts displayed under a section heading. */
export interface ShortcutGroup {
  /** The section heading, as a locale key (e.g. "shortcuts.group.navigation"). */
  categoryKey: LocaleKey;
  /** List of shortcuts belonging to this group. */
  items: ShortcutItem[];
}

/**
 * Complete catalog of keyboard shortcuts available in Hattera,
 * organized logically into categories for quick reference.
 */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    categoryKey: "shortcuts.group.navigation",
    items: [
      {
        id: "command-palette",
        labelKey: "shortcuts.item.commandPalette",
        macKeys: ["⌘", "K"],
        winKeys: ["Ctrl", "K"],
      },
      {
        id: "new-conversation",
        labelKey: "shortcuts.item.newConversation",
        macKeys: ["⌘", "N"],
        winKeys: ["Ctrl", "N"],
      },
      {
        id: "new-bot",
        labelKey: "shortcuts.item.newBot",
        macKeys: ["⌘", "⇧", "N"],
        winKeys: ["Ctrl", "Shift", "N"],
      },
      {
        id: "jump-bot",
        labelKey: "shortcuts.item.jumpBot",
        macKeys: ["⌘", "1–9"],
        winKeys: ["Ctrl", "1–9"],
      },
      {
        id: "panel-tab",
        labelKey: "shortcuts.item.panelTab",
        macKeys: ["⌘", "⇧", "1–5"],
        winKeys: ["Ctrl", "Shift", "1–5"],
      },
      {
        id: "toggle-panel",
        labelKey: "shortcuts.item.togglePanel",
        macKeys: ["⌘", "\\"],
        winKeys: ["Ctrl", "\\"],
      },
      {
        // Control, not Command, on a Mac too: ⌘` already cycles windows.
        id: "toggle-terminal",
        labelKey: "shortcuts.item.toggleTerminal",
        macKeys: ["⌃", "`"],
        winKeys: ["Ctrl", "`"],
      },
      {
        id: "switch-bot",
        labelKey: "shortcuts.item.switchBot",
        macKeys: ["⌘", "⇧", "[ / ]"],
        winKeys: ["Ctrl", "Shift", "[ / ]"],
      },
      {
        // UI-21. During a Live call the same chord mutes instead.
        id: "switch-mode",
        labelKey: "shortcuts.item.switchMode",
        macKeys: ["⌘", "⇧", "M"],
        winKeys: ["Ctrl", "Shift", "M"],
      },
      {
        id: "toggle-sidebar",
        labelKey: "shortcuts.item.toggleSidebar",
        macKeys: ["⌘", "B"],
        winKeys: ["Ctrl", "B"],
      },
      {
        id: "sidebar-rows",
        labelKey: "shortcuts.item.sidebarRows",
        macKeys: ["↑ / ↓"],
        winKeys: ["↑ / ↓"],
      },
      {
        id: "find-conversation",
        labelKey: "shortcuts.item.findConversation",
        macKeys: ["⌘", "F"],
        winKeys: ["Ctrl", "F"],
      },
    ],
  },
  {
    categoryKey: "shortcuts.group.chat",
    items: [
      {
        id: "send-message",
        labelKey: "shortcuts.item.sendMessage",
        macKeys: ["Return"],
        winKeys: ["Enter"],
      },
      {
        id: "new-line",
        labelKey: "shortcuts.item.newLine",
        macKeys: ["⇧", "Return"],
        winKeys: ["Shift", "Enter"],
      },
      {
        id: "edit-last-message",
        labelKey: "shortcuts.item.editLastMessage",
        macKeys: ["↑"],
        winKeys: ["↑"],
      },
      {
        id: "stop-turn",
        labelKey: "shortcuts.item.stopTurn",
        macKeys: ["Esc"],
        winKeys: ["Esc"],
      },
      {
        id: "close-panel",
        labelKey: "shortcuts.item.closePanel",
        macKeys: ["Esc"],
        winKeys: ["Esc"],
      },
      {
        id: "shortcuts-cheat-sheet",
        labelKey: "shortcuts.item.shortcutsCheatSheet",
        macKeys: ["⌘", "/"],
        winKeys: ["Ctrl", "/"],
      },
    ],
  },
  {
    categoryKey: "shortcuts.group.calls",
    items: [
      {
        id: "live-call-mute",
        labelKey: "shortcuts.item.liveCallMute",
        macKeys: ["⌘", "⇧", "M"],
        winKeys: ["Ctrl", "Shift", "M"],
      },
      {
        id: "live-call-hang-up",
        labelKey: "shortcuts.item.liveCallHangUp",
        macKeys: ["⌘", "⇧", "H"],
        winKeys: ["Ctrl", "Shift", "H"],
      },
    ],
  },
  {
    categoryKey: "shortcuts.group.groups",
    items: [
      {
        id: "save-bulletin",
        labelKey: "shortcuts.item.saveBulletin",
        macKeys: ["⌘", "Return"],
        winKeys: ["Ctrl", "Enter"],
      },
      {
        id: "reorder-section",
        labelKey: "shortcuts.item.reorderSection",
        macKeys: ["⌥", "↑ / ↓"],
        winKeys: ["Alt", "↑ / ↓"],
      },
    ],
  },
];

type Keys = Pick<ShortcutItem, "macKeys" | "winKeys">;
const ENTER: Keys = { macKeys: ["Return"], winKeys: ["Enter"] };
const SHIFT_ENTER: Keys = { macKeys: ["⇧", "Return"], winKeys: ["Shift", "Enter"] };
/** [send, new line] for each choice but the catalog's own Enter. */
const SEND_ROWS: Record<Exclude<SendKey, "enter">, [Keys, Keys]> = {
  "shift-enter": [SHIFT_ENTER, ENTER],
  "mod-enter": [{ macKeys: ["⌘", "Return"], winKeys: ["Ctrl", "Enter"] }, ENTER],
};

/** The catalog with its send and new-line rows following Settings →
 * Appearance → Send messages with. */
export function shortcutGroupsFor(sendKey: SendKey): readonly ShortcutGroup[] {
  if (sendKey === "enter") return SHORTCUT_GROUPS;
  const [send, newLine] = SEND_ROWS[sendKey];
  return SHORTCUT_GROUPS.map((group) => ({
    ...group,
    items: group.items.map((item) =>
      item.id === "send-message" ? { ...item, ...send }
        : item.id === "new-line" ? { ...item, ...newLine }
          : item),
  }));
}

/** ⌘B / Ctrl+B, alone: fold or open the sidebar (SB6). */
export function isSidebarToggle(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing" | "defaultPrevented">): boolean {
  return !event.defaultPrevented && !event.isComposing && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "b";
}

/** Help chords must not interrupt editing, composition, or another dialog. */
export function shouldOpenKeyboardShortcuts(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey) return false;
  const helpKey = event.key === "?" && !event.metaKey && !event.ctrlKey;
  const helpChord = event.key === "/" && (event.metaKey || event.ctrlKey) && !event.shiftKey;
  if (!helpKey && !helpChord) return false;
  const target = event.target;
  return !(target instanceof HTMLElement && (
    target.isContentEditable || target.closest("input, textarea, select, dialog, [role=dialog]")
  ));
}

/**
 * Detect whether the current host platform is macOS.
 * Checks Electron's window.ogb bridge first, falling back to navigator.userAgent.
 */
export function isMacPlatform(): boolean {
  if (typeof window !== "undefined" && window.ogb?.platform) {
    return window.ogb.platform === "darwin";
  }
  if (typeof navigator !== "undefined" && navigator.userAgent) {
    return navigator.userAgent.includes("Mac");
  }
  return true;
}

/**
 * Resolve the appropriate key representation for a shortcut item based on the host OS.
 */
export function shortcutKeysForPlatform(
  item: ShortcutItem,
  isMac: boolean = isMacPlatform(),
): string[] {
  return isMac ? item.macKeys : item.winKeys;
}

/**
 * Filter shortcut groups by query matching item descriptions or keys, in
 * the language the sheet is shown in.
 */
export function filterShortcutGroups(
  groups: readonly ShortcutGroup[],
  query: string,
  isMac: boolean = isMacPlatform(),
): ShortcutGroup[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...groups];

  return groups
    .map((group) => {
      const filteredItems = group.items.filter((item) => {
        const keys = shortcutKeysForPlatform(item, isMac).join(" ").toLowerCase();
        return (
          t(item.labelKey).toLowerCase().includes(normalized) ||
          t(group.categoryKey).toLowerCase().includes(normalized) ||
          keys.includes(normalized)
        );
      });
      return { ...group, items: filteredItems };
    })
    .filter((group) => group.items.length > 0);
}
