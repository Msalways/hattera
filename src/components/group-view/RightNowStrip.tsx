// The room's Right now strip (UI-31, ui-plan 3.5): one line per member at
// work, from the same ring its sidebar row wears and its live presence.
// A line opens where the member works. Nothing shows while all are idle.
import { openThread, visibleMessages, type Bot } from "@/state/store";
import { shallowEqual, useAppSelector, useGetState, useStoreDispatch } from "@/state/app-store";
import { useShowThreads } from "@/lib/thread-preferences";
import { rightNowLine } from "@/lib/room-activity";
import { t } from "@/lib/i18n";
import { botLiveState } from "../sidebar/live-state";
import { PresenceRingMark } from "../sidebar/PresenceRingMark";
import { BotAvatar } from "../Avatar";
import type { Presence } from "../../../shared/api/presence";

export function RightNowStrip({ members }: { members: Bot[] }) {
  const dispatch = useStoreDispatch();
  const getState = useGetState();
  const showThreads = useShowThreads();
  const presence = useAppSelector((state) => members.map((member) => state.presence[member.id]), shallowEqual);
  const pendingQueued = useAppSelector((state) => state.pendingQueued);
  const instances = useAppSelector((state) => state.instances);
  const groups = useAppSelector((state) => state.groups);
  const place = (member: Bot, where: Presence["where"] | undefined): string | null => {
    if (!where) return null;
    if (where.roomId) {
      const room = groups.find((group) => group.id === where.roomId);
      return room?.tasks?.find((task) => task.threadId === where.threadId)?.title ?? room?.name ?? null;
    }
    return member.tasks?.find((task) => task.threadId === where.threadId)?.title ?? null;
  };
  const lines = members.flatMap((member, index) => {
    const live = botLiveState(member, visibleMessages(member), pendingQueued, instances);
    const where = presence[index]?.where;
    const text = rightNowLine({ name: member.name, ring: live.ring, presence: presence[index], failure: live.failure, place: place(member, where) });
    return text ? [{ member, live, where, text }] : [];
  });
  if (!lines.length) return null;
  return (
    <div className="w-full px-5">
      <section data-right-now="" aria-label={t("room.rightNow.label")} className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-1">
        <span className="text-[11px] font-medium text-ink-secondary">{t("room.rightNow.label")}</span>
        {lines.map(({ member, live, where, text }) => (
          <button key={member.id} type="button" data-right-now-line={member.id} disabled={!where}
            onClick={() => { if (where) openThread(dispatch, { botId: member.id, threadId: where.threadId }, getState(), showThreads); }}
            className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[12px] text-ink enabled:hover:bg-raised/50 disabled:cursor-default">
            <span className="relative flex shrink-0">
              <BotAvatar bot={member} size={16} motion="none" motionKey={0} animated={false} />
              <PresenceRingMark ring={live.ring} failure={live.failure} />
            </span>
            <span dir="auto" className="truncate">{text}</span>
          </button>
        ))}
      </section>
    </div>
  );
}
