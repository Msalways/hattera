// The command palette's Actions (F1): the app's common commands, found by
// typing part of their name, shown first. An empty query lists them all; a
// command that needs a bot on screen is left out without one, and Compact
// while that bot's turn runs.
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { WorkMode } from "../../shared/shows-in";

export interface PaletteAction {
  id: "new-conversation" | "compact" | "new-bot" | "switch-mode" | "needs-you" | "routines" | "team-map" | "settings" | "appearance" | "shortcuts";
  label: string;
  /** A shortcut-sheet id whose keys the row shows. */
  shortcut?: string;
}

const ACTIONS: ReadonlyArray<{ id: PaletteAction["id"]; label: LocaleKey; shortcut?: string; needsBot?: true; needsIdle?: true }> = [
  { id: "new-conversation", label: "palette.action.newConversation", shortcut: "new-conversation", needsBot: true },
  // UI-54: as /compact does, only while no turn runs in the open chat
  { id: "compact", label: "palette.action.compact", needsBot: true, needsIdle: true },
  { id: "new-bot", label: "palette.action.newBot", shortcut: "new-bot" },
  // UI-21: named for where it goes, so "code" or "personal" finds it
  { id: "switch-mode", label: "palette.action.switchMode", shortcut: "switch-mode" },
  { id: "needs-you", label: "palette.action.needsYou" },
  { id: "routines", label: "palette.action.routines" },
  { id: "team-map", label: "palette.action.teamMap" },
  { id: "settings", label: "palette.action.settings" },
  { id: "appearance", label: "palette.action.appearance" },
  { id: "shortcuts", label: "palette.action.shortcuts", shortcut: "shortcuts-cheat-sheet" },
];

export function paletteActions(query: string, context: { botOpen: boolean; botBusy?: boolean; workMode?: WorkMode }): PaletteAction[] {
  const q = query.trim().toLowerCase();
  const other = context.workMode === "code" ? t("workMode.personal") : t("workMode.code");
  return ACTIONS.flatMap((action) => {
    if (action.needsBot && !context.botOpen) return [];
    if (action.needsIdle && context.botBusy) return [];
    const label = action.id === "switch-mode" ? t("palette.action.switchMode", { mode: other }) : t(action.label);
    if (q && !label.toLowerCase().includes(q)) return [];
    return [{ id: action.id, label, ...(action.shortcut ? { shortcut: action.shortcut } : {}) }];
  });
}
