// What a live team map card shows (UI-33, ui-plan 3.6): the ring the
// sidebar row wears, the status word, what the bot does now, where, the
// model that actually ran, its last result, and one button. Board cards and
// List rows read the same thing, so the two views never disagree.
import { useCallback } from "react";
import { openBot, openBotThread, openThread, type Bot } from "@/state/store";
import { useAppSelector, useGetState, useStoreDispatch } from "@/state/app-store";
import { usePresence } from "@/state/resources";
import { useShowThreads } from "@/lib/thread-preferences";
import { nowDoing, type PresenceRing } from "@/lib/presence-line";
import { teamMapAction, teamMapLast, teamMapLiveThread, teamMapModel, teamMapStatusLabel, teamMapWhere } from "@/lib/team-map";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { botModelRouted } from "../RoutedModelNotice";
import { threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { useVisibleMessages } from "../sidebar/botRow";
import { botLiveState } from "../sidebar/live-state";

export interface TeamMapLive {
  ring: PresenceRing | null;
  failure: string | null;
  status: string;
  now: string | null;
  where: string | null;
  model: ReturnType<typeof teamMapModel>;
  last: string | null;
  action: string;
  /** Opens the bot's live work: the room or thread it works in now, else
   * the thread waiting on the owner or working, else the bot. */
  open: () => void;
}

/** One bot's live card data. Reads only this bot's presence, so a frame for
 * another bot leaves the card as it is (UI-05). */
export function useTeamMapLive(bot: Bot): TeamMapLive {
  const dispatch = useStoreDispatch();
  const getState = useGetState();
  const showThreads = useShowThreads();
  const presence = usePresence(bot.id);
  const pendingQueued = useAppSelector((state) => state.pendingQueued);
  const instances = useAppSelector((state) => state.instances);
  const routingConfig = useAppSelector((state) => state.config);
  const roomId = presence?.where?.roomId;
  const roomName = useAppSelector((state) => (roomId ? state.groups.find((group) => group.id === roomId)?.name : undefined));
  const visible = useVisibleMessages(bot);
  const clock = useRelativeNow();
  const live = botLiveState(bot, visible, pendingQueued, instances);
  const instance = instances.find((item) => item.instanceId === bot.modelSelection.instanceId);
  const model = teamMapModel({
    actual: presence?.model,
    routed: botModelRouted(bot, routingConfig, false),
    fixed: bot.modelSelection.model,
    label: (id) => instance?.models.options.find((option) => option.id === id)?.label ?? id,
  });
  const where = live.ring ? presence?.where ?? null : null;
  const open = useCallback(() => {
    if (where) {
      openThread(dispatch, { botId: bot.id, threadId: where.threadId }, getState(), showThreads);
      return;
    }
    const thread = teamMapLiveThread(bot);
    if (thread) openBotThread(dispatch, bot, thread, showThreads);
    else openBot(dispatch, bot, showThreads);
  }, [dispatch, getState, showThreads, bot, where]);
  return {
    ring: live.ring,
    failure: live.failure,
    status: teamMapStatusLabel(live.ring),
    now: nowDoing(live.ring, presence),
    where: teamMapWhere(where, bot, roomId && roomName ? [{ id: roomId, name: roomName }] : []),
    model,
    last: teamMapLast(presence?.last, (at) => threadUpdatedLabel(at, clock)),
    action: teamMapAction(live.ring, bot.name),
    open,
  };
}

const MODEL_HINT = { actual: "canvas.model.actualHint", auto: "canvas.model.autoHint", fixed: "canvas.model.fixedHint" } as const;

/** Now doing, where and model, last result: one line each, truncated, with
 * a line held for each so a card keeps its height as they come and go. */
export function LiveLines({ live, className }: { live: TeamMapLive; className?: string }) {
  return (
    <span className={cn("block min-w-0 space-y-0.5 text-[11px] leading-4", className)}>
      <span data-testid="map-now" className={cn("block truncate", live.now ? "text-ink" : "text-ink-secondary")}>{live.now ?? live.status}</span>
      <span className="flex min-w-0 items-center gap-1 text-ink-secondary">
        {live.where && <span data-testid="map-where" className="min-w-0 truncate">{live.where}</span>}
        {live.where && <span aria-hidden="true">·</span>}
        <span data-testid="map-model" data-model-source={live.model.source} title={t(MODEL_HINT[live.model.source])} className="min-w-0 shrink-0 truncate">{live.model.text}</span>
      </span>
      <span data-testid="map-last" className="block truncate text-ink-secondary">{live.last ?? " "}</span>
    </span>
  );
}

/** The card's status dot and word, coloured by its ring. */
export function StatusWord({ live }: { live: TeamMapLive }) {
  return (
    <span data-testid="map-status" data-ring={live.ring ?? "idle"} className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-ink-secondary">
      <span aria-hidden="true" className={cn("size-1.5 rounded-full",
        live.ring === "working" ? "bg-success" : live.ring === "needs_you" ? "bg-warning" : live.ring === "failed" ? "bg-danger" : "bg-ink-secondary/35")} />
      {live.status}
    </span>
  );
}
