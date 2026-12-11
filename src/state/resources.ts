// Reads of the server's resources from the app store, one resource at a time
// (UI-05). A view that uses these re-renders when the resource it shows
// changes, not for every frame the app receives. Bots and rooms are kept by
// the reducer, which gives a changed bot a new object and leaves the others
// as they were; these hooks select by that identity.
import { useCallback } from "react";
import type { ConfigStatus } from "../../shared/api/config";
import type { InstanceInfo } from "../../shared/api/instances";
import type { NeedsYouRead } from "../../shared/api/needs-you";
import type { Presence } from "../../shared/api/presence";
import type { ToolEvent } from "../../shared/tool-events";
import type { LiveTurn, ThoughtRecord } from "@/lib/live-turn";
import { shallowEqual, useAppSelector, useStoreDispatch } from "./app-store";
import { saveNeedsYouRead, type NeedsYouList } from "./needs-you";
import type { AppState, Bot, Group } from "./store";

export function useBots(): Bot[] {
  return useAppSelector((state) => state.bots);
}

export function useBot(botId: string | null | undefined): Bot | undefined {
  return useAppSelector((state) => (botId ? state.bots.find((bot) => bot.id === botId) : undefined));
}

export function useGroups(): Group[] {
  return useAppSelector((state) => state.groups);
}

export function useGroup(groupId: string | null | undefined): Group | undefined {
  return useAppSelector((state) => (groupId ? state.groups.find((group) => group.id === groupId) : undefined));
}

/** The named teams and whether they have loaded. */
export function useSections(): Pick<AppState, "sections" | "sectionsStatus"> {
  return useAppSelector((state) => ({ sections: state.sections, sectionsStatus: state.sectionsStatus }), shallowEqual);
}

export function useInstances(): InstanceInfo[] {
  return useAppSelector((state) => state.instances);
}

export function useConfig(): ConfigStatus | null {
  return useAppSelector((state) => state.config);
}

/** What a presence mark shows for one bot: working, waiting, unread. A frame
 * that changes anything else about the bot (its transcript, its settings)
 * does not re-render a view that reads only this. */
export interface BotPresence {
  busy: boolean;
  unread: boolean;
  waitingForTeammates: boolean;
  activity: Bot["activity"];
}

export function useBotPresence(botId: string): BotPresence | undefined {
  return useAppSelector((state) => {
    const bot = state.bots.find((candidate) => candidate.id === botId);
    return bot ? { busy: bot.busy === true, unread: bot.unread, waitingForTeammates: bot.waitingForTeammates === true, activity: bot.activity } : undefined;
  }, shallowEqual);
}

/** One thread's streamed turn and its kept thoughts: a text delta on another
 * thread does not re-render a view that reads these. */
export function useThreadThinking(threadId: string): { liveTurn: LiveTurn | undefined; thoughts: ThoughtRecord[] | undefined } {
  return useAppSelector((state) => ({ liveTurn: state.liveTurns[threadId], thoughts: state.thoughts[threadId] }), shallowEqual);
}

/** A bot's live presence (SV-03): state, now doing, where, model, last
 * result. A frame for another bot does not re-render a view that reads this. */
export function usePresence(botId: string | null | undefined): Presence | undefined {
  return useAppSelector((state) => (botId ? state.presence[botId] : undefined));
}

/** One thread's structured tool events (SV-02), newest last. */
export function useThreadToolEvents(threadId: string | null | undefined): ToolEvent[] | undefined {
  return useAppSelector((state) => (threadId ? state.toolEvents[threadId] : undefined));
}

/** What only the owner can do now (UI-07), newest first; null until the
 * server has answered. A presence or chat frame does not re-render a view
 * that reads only this. */
export function useNeedsYou(): NeedsYouList {
  return useAppSelector((state) => state.needsYou);
}

/** Mark items seen, for later, or new again. The answer replaces the list;
 * a failure rejects and leaves the list as it was. */
export function useSetNeedsYouRead(): (itemIds: string[], read: NeedsYouRead) => Promise<void> {
  const dispatch = useStoreDispatch();
  return useCallback(async (itemIds, read) => {
    const items = await saveNeedsYouRead(itemIds, read);
    dispatch({ type: "needsYouHydrated", items });
  }, [dispatch]);
}
