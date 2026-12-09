import { memo } from "react";
import { openBot, type Bot } from "@/state/store";
import { avatarCropRadius, botAvatarProfile } from "../../../shared/bot-avatar";
import { BotAvatar } from "../Avatar";
import { stateForBot } from "@/lib/mascot";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { type SidebarDensity } from "@/lib/sidebar-preferences";
import { sidebarSectionAttention } from "@/lib/sidebar-attention";
import { SidebarSectionHeader } from "../SidebarSectionHeader";
import { useShowThreads } from "@/lib/thread-preferences";
import { sidebarBotActivityTasks } from "../SidebarBotActivity";
import { BotListItem } from "./BotListItem";
import { type BotRowProps, useVisibleMessages } from "./botRow";
import { openBotContextMenu } from "./shared";

export const PinnedBotCircle = memo(function PinnedBotCircle({ bot, selected, mascotMotion, pendingQueued, dispatch, onMenu }: BotRowProps) {
  const showThreads = useShowThreads();
  const visible = useVisibleMessages(bot);
  const activityTasks = sidebarBotActivityTasks(bot, pendingQueued);
  const waiting = bot.activity === "waiting-on-you" || activityTasks.some((task) => task.activity === "waiting-on-you");
  const working = !waiting && (Boolean(bot.busy) || activityTasks.some((task) => task.busy || task.activity === "working"));
  const unread = bot.unread || activityTasks.some((task) => task.unread);
  const radius = avatarCropRadius(botAvatarProfile(bot).avatarCrop);
  return (
    <button
      type="button"
      data-sidebar-bot-row={bot.id}
      aria-current={selected ? "page" : undefined}
      aria-label={`${bot.name}${waiting ? ` · ${t("sidebar.preview.waiting")}` : working ? ` · ${t("chat.activity.working")}` : ""}${unread ? ` · ${t("task.unread")}` : ""}`}
      title={bot.name}
      onClick={() => openBot(dispatch, bot, showThreads)}
      onContextMenu={(event) => openBotContextMenu(onMenu, bot.id, event)}
      className="flex min-w-0 flex-col items-center gap-1 rounded-lg px-1 py-1 text-center outline-none focus-visible:ring-1 focus-visible:ring-accent/60"
    >
      <span className="relative">
        <span
          className={cn(
            "flex size-16 items-center justify-center overflow-hidden",
            selected && "ring-2 ring-accent ring-offset-2 ring-offset-panel",
          )}
          style={{ borderRadius: radius }}
        >
          <BotAvatar
            bot={bot}
            state={stateForBot({ ...bot, messages: visible })}
            size={64}
            motion={mascotMotion?.kind ?? "none"}
            motionKey={mascotMotion?.nonce ?? 0}
            animated={working || Boolean(bot.unread) || (mascotMotion?.kind ?? "none") !== "none"}
          />
        </span>
        {unread && (
          <span className="absolute top-0.5 right-0.5 size-2.5 rounded-full border-2 border-panel bg-accent" aria-label={t("task.unreadMany")} />
        )}
        {working && (
          <span
            data-testid="working-dot"
            className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-panel bg-success"
          />
        )}
        {waiting && (
          <span
            data-testid="waiting-dot"
            role="status"
            aria-label={t("sidebar.preview.waiting")}
            title={t("sidebar.preview.waiting")}
            className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-panel bg-warning"
          />
        )}
      </span>
      <span className="w-full truncate text-center text-[11px] leading-4 text-ink">{bot.name}</span>
    </button>
  );
});

/** The same pinned bots as the circle grid, as normal rows, so their threads
 * and thread menu stay reachable. Not a reorderable section. */
export function PinnedCircleThreadSection({
  bots,
  collapsed,
  onToggle,
  row,
}: {
  bots: Bot[];
  collapsed: boolean;
  onToggle: () => void;
  row: (bot: Bot) => BotRowProps;
}) {
  const name = t("sidebar.section.pinned");
  return (
    <div data-sidebar-pinned-circle-threads="" className="flex flex-col gap-0.5 pt-3">
      <SidebarSectionHeader
        name={name}
        collapsed={collapsed}
        attention={collapsed ? sidebarSectionAttention(bots, []) : undefined}
        onToggle={onToggle}
        reorderable={false}
        dragging={false}
      />
      {!collapsed && bots.map((bot) => <BotListItem key={bot.id} {...row(bot)} />)}
    </div>
  );
}

export function PinnedBotRoster({
  bots,
  density,
  circles,
  row,
}: {
  bots: Bot[];
  density: SidebarDensity;
  circles: boolean;
  row: (bot: Bot) => BotRowProps;
}) {
  if (circles && density !== "icons") {
    return (
      <div
        data-sidebar-pinned-circles=""
        className="grid gap-1 px-1 pb-1"
        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(84px, 1fr))" }}
      >
        {bots.map((bot) => <PinnedBotCircle key={bot.id} {...row(bot)} />)}
      </div>
    );
  }
  return (
    <>
      {bots.map((bot) => <BotListItem key={bot.id} {...row(bot)} />)}
    </>
  );
}
