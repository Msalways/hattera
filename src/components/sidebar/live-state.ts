// A bot's live state as the sidebar row reads it (UI-20), in one place so the
// team map (UI-33) and the room's Right now strip (UI-31) show the same ring
// for the same bot: needs you outranks working, working outranks a failed
// last turn, and a teammate wait or a queued message keeps its own quiet dot.
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";
import { presenceRing, type PresenceRing } from "@/lib/presence-line";
import { sidebarBotActivityTasks } from "../SidebarBotActivity";
import { lastTurnFailure } from "./shared";

export interface BotLiveState {
  waiting: boolean;
  working: boolean;
  teammateWait: boolean;
  queued: boolean;
  /** Why the last turn failed, only while nothing newer is under way. */
  failure: string | null;
  ring: PresenceRing | null;
}

/** `visible` is the bot's visible branch (useVisibleMessages). */
export function botLiveState(bot: Bot, visible: Message[], pendingQueued: AppState["pendingQueued"], instances: InstanceInfo[]): BotLiveState {
  const tasks = sidebarBotActivityTasks(bot, pendingQueued);
  const waiting = bot.activity === "waiting-on-you" || tasks.some((task) => task.activity === "waiting-on-you");
  // Real work in a sibling still outranks an idle coordination wait.
  const working = !waiting && (Boolean(bot.busy) || tasks.some((task) => task.busy || task.activity === "working"));
  const teammateWait = !waiting && !working && (Boolean(bot.waitingForTeammates) || tasks.some((task) => Boolean(task.waitingForTeammates)));
  const queued = tasks.some((task) => task.queued);
  // the last turn failed: a small warning ring, never the error as the preview
  const failure = working || waiting || teammateWait || queued ? null : lastTurnFailure(bot, visible, instances);
  return { waiting, working, teammateWait, queued, failure, ring: presenceRing({ working, waiting, failed: Boolean(failure) }) };
}
