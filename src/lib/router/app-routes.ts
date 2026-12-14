// Routes against the store: which route the window shows now, and how to
// open a route. The URL is the address of a view; the store still holds the
// view for its many readers (selectedId, activeView, appSettingsOpen), and
// use-route-sync keeps the two in step.
import type { NotificationTarget } from "@/lib/notify";
import { botOpensTo, openBot, openBotThread, type Action, type AppState } from "@/state/store";
import type { Route, View } from "./routes";

type Dispatch = (action: Action) => void;
type Owner = { threadId: string; tasks?: Array<{ threadId: string }> };

const owns = (owner: Owner, threadId: string) =>
  owner.threadId === threadId || (owner.tasks ?? []).some((task) => task.threadId === threadId);

/** The route of what the window shows, or null while it is on its way
 * somewhere: before the first snapshot, or while a thread switch it asked
 * for has not landed (the thread on screen is about to change). */
export function routeOfState(state: AppState): Route | null {
  if (!state.hydrated) return null;
  const settings = state.appSettingsOpen ? { settings: state.appSettingsSection } : {};
  if (state.activeView !== "chat") return { view: { kind: state.activeView }, ...settings };
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const panel = state.computerOpen ? { panel: state.panelTab } : {};
  if (bot) return bot.switchingTo ? null : { view: { kind: "bot", botId: bot.id, threadId: bot.threadId }, ...settings, ...panel };
  const room = state.groups.find((candidate) => candidate.id === state.selectedId);
  if (room) return room.switchingTo ? null : { view: { kind: "room", roomId: room.id, threadId: room.threadId }, ...settings };
  return { view: { kind: "home" }, ...settings };
}

/** Whether what a view names is still here: its bot or room, and its thread. */
export function viewExists(state: Pick<AppState, "bots" | "groups">, view: View): boolean {
  if (view.kind !== "bot" && view.kind !== "room") return true;
  const id = view.kind === "bot" ? view.botId : view.roomId;
  const owner = state.bots.find((candidate) => candidate.id === id) ?? state.groups.find((candidate) => candidate.id === id);
  return owner !== undefined && (view.threadId === undefined || owns(owner, view.threadId));
}

/** Open a view as a row, a link or a pasted URL names it. A bot or room
 * this window does not know, or a thread its owner does not have, opens
 * what is left of it and says what is gone where the person can see it.
 * Returns whether everything named was found. A bot-to-bot channel is a
 * room only to /room/ URLs: a /bot/ URL (and a chat link) never opens one. */
export function openView(dispatch: Dispatch, state: AppState, view: View, threadsShown: boolean): boolean {
  switch (view.kind) {
    case "home":
      return true;
    case "routines":
      if (state.activeView !== "routines") dispatch({ type: "showRoutines" });
      return true;
    case "team-map":
      if (state.activeView !== "team-map") dispatch({ type: "showTeamMap" });
      return true;
    case "bot":
    case "room":
      break;
  }
  const id = view.kind === "bot" ? view.botId : view.roomId;
  const { threadId } = view;
  const reveal = (shown: string) => dispatch({ type: "revealThread", threadId: shown });
  const bot = state.bots.find((candidate) => candidate.id === id);
  const room = bot ? undefined : state.groups.find((candidate) => candidate.id === id && (view.kind === "room" || !candidate.dm));
  if (bot) {
    if (threadId === undefined) {
      openBot(dispatch, bot, threadsShown);
      reveal(botOpensTo(bot, threadsShown));
      return true;
    }
    if (owns(bot, threadId)) {
      openBotThread(dispatch, bot, threadId, threadsShown);
      reveal(threadId);
      return true;
    }
    openBot(dispatch, bot, threadsShown);
    dispatch({ type: "notice", notice: { kind: "thread-gone", botName: bot.name } });
    return false;
  }
  if (room) {
    // Opening a room shows its current thread; only a named one is switched to.
    if (threadId !== undefined && !owns(room, threadId)) {
      dispatch({ type: "select", id: room.id });
      dispatch({ type: "notice", notice: { kind: "thread-gone", botName: room.name } });
      return false;
    }
    dispatch({ type: "select", id: room.id });
    if (threadId !== undefined && room.threadId !== threadId) dispatch({ type: "switchGroupTask", groupId: room.id, threadId });
    reveal(threadId ?? room.threadId);
    return true;
  }
  showChatNotice(dispatch, state, { kind: threadId === undefined ? "bot-gone" : "thread-gone", botName: null });
  return false;
}

/** A dead link's notice lives in the chat column, so one opened from the
 * team map or the routines page returns to the open chat to show it. */
export function showChatNotice(dispatch: Dispatch, state: AppState, notice: NonNullable<AppState["notice"]>): void {
  if (state.activeView !== "chat" && state.selectedId) dispatch({ type: "select", id: state.selectedId });
  dispatch({ type: "notice", notice });
}

/** Open a route: its view, and Settings over it or not. Settings closes
 * first, so the view opens in front, and opens last, over it. */
export function openRoute(dispatch: Dispatch, state: AppState, route: Route, threadsShown: boolean): void {
  if (!route.settings && state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false });
  openView(dispatch, state, route.view, threadsShown);
  // A URL with a panel tab opens the panel there. One without leaves the
  // panel as it is: a chat link or a notification moves the conversation,
  // not the panel beside it.
  if (route.panel && (!state.computerOpen || state.panelTab !== route.panel)) {
    dispatch({ type: "togglePanel", open: true, tab: route.panel });
  }
  if (route.settings && (!state.appSettingsOpen || state.appSettingsSection !== route.settings)) {
    dispatch({ type: "toggleAppSettings", open: true, section: route.settings });
  }
}

/** Where a notification's click goes. A room's approval or question carries
 * the asking bot with the room's thread: that is the room. A cross-bot
 * routine receipt carries the executing bot but reports into the requesting
 * bot's thread: that is the thread's owner. A thread no bot has any more is
 * its bot. */
export function routeForNotification(target: NotificationTarget, state: Pick<AppState, "bots" | "groups">): Route {
  const room = state.groups.find((candidate) => owns(candidate, target.threadId));
  if (room) return { view: { kind: "room", roomId: room.id, threadId: target.threadId } };
  const bot = state.bots.find((candidate) => owns(candidate, target.threadId)) ??
    state.bots.find((candidate) => candidate.id === target.botId);
  if (bot && owns(bot, target.threadId)) return { view: { kind: "bot", botId: bot.id, threadId: target.threadId } };
  return { view: { kind: "bot", botId: bot?.id ?? target.botId } };
}
