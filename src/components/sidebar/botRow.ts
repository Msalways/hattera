import { useMemo, type Dispatch } from "react";
import { visibleMessages, type Action, type AppState, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { llmThreadTitlesEnabled } from "@/lib/feature-flags";
import { activeLocale } from "@/lib/i18n";
import { type SidebarDensity } from "@/lib/sidebar-preferences";
import { type MenuState } from "./shared";
import type { Presence } from "../../../shared/api/presence";

/** What a bot row shows besides its bot. The sidebar works these out once
 * per store event (botRowProps) and the row is memoized on them, so an event
 * re-renders only the rows whose bot, or whose part of these, changed. */
export interface BotRowProps {
  bot: Bot;
  selected: boolean;
  deleting: boolean;
  /** The selected bot's mascot nudge; null on every other row. */
  mascotMotion: AppState["mascotMotion"];
  /** A thread being opened from a chip or #Title link, when it is one of
   * this bot's; null otherwise. */
  reveal: AppState["revealThread"];
  pendingQueued: AppState["pendingQueued"];
  instances: InstanceInfo[];
  liveCall: AppState["liveCall"];
  /** The app language. Rows show catalog strings, so a change re-renders them. */
  locale: string;
  generatedTitles: boolean;
  density: SidebarDensity;
  /** Quiet rows: name and status only (see sidebar-preferences). */
  quiet: boolean;
  query: string;
  /** The bot's live presence (SV-03), or null before its first report. The
   * store keeps one object per bot until it changes, so the memoized row
   * re-renders only for its own bot's frames. */
  presence: Presence | null;
  dispatch: Dispatch<Action>;
  onMenu: (menu: MenuState) => void;
}

/** One bot row's props from the store state and the sidebar's layout. */
export function botRowProps(
  state: AppState,
  dispatch: Dispatch<Action>,
  bot: Bot,
  layout: Pick<BotRowProps, "density" | "quiet" | "query" | "onMenu">,
): BotRowProps {
  const selected = state.activeView === "chat" && state.selectedId === bot.id;
  const reveal = state.revealThread;
  return {
    ...layout,
    bot,
    selected,
    deleting: state.deletingBots[bot.id] === true,
    mascotMotion: selected && state.mascotMotion?.botId === bot.id ? state.mascotMotion : null,
    reveal: reveal && (bot.threadId === reveal.threadId || bot.tasks?.some((task) => task.threadId === reveal.threadId)) ? reveal : null,
    pendingQueued: state.pendingQueued,
    instances: state.instances,
    liveCall: state.liveCall,
    locale: activeLocale(),
    generatedTitles: llmThreadTitlesEnabled(state.config),
    presence: state.presence[bot.id] ?? null,
    dispatch,
  };
}

/** The bot's visible branch, worked out again only when its transcript or
 * active leaf changes, not on every change to the bot. */
export function useVisibleMessages(bot: Bot): Message[] {
  const { messages, activeLeafId } = bot;
  return useMemo(() => visibleMessages({ messages, activeLeafId }), [messages, activeLeafId]);
}
