// Under the open bot's row while thread lists are off (SB1): its few most
// recent other conversations, so a new chat never hides the earlier ones.
// Each opens with one click; the full list stays in the bot's thread
// picker and in Settings' "Show threads".
import type { Dispatch } from "react";
import { t } from "@/lib/i18n";
import { recentConversations } from "@/lib/conversations";
import type { Action, Bot } from "@/state/store";
import { threadRecency, threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";

export const RECENT_CONVERSATIONS = 3;

export function RecentConversations({ bot, dispatch }: { bot: Pick<Bot, "id" | "name" | "threadId" | "tasks">; dispatch: Dispatch<Action> }) {
  const now = useRelativeNow();
  const recent = recentConversations(bot, RECENT_CONVERSATIONS);
  if (!recent.length) return null;
  return (
    <ul data-sidebar-recent-conversations="" aria-label={t("sidebar.recent.aria", { name: bot.name })} className="mb-1 ml-9 mr-2 flex flex-col">
      {recent.map((task) => (
        <li key={task.threadId}>
          <button
            type="button"
            data-sidebar-thread-row=""
            onClick={() => dispatch({ type: "switchTask", botId: bot.id, threadId: task.threadId })}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span className="min-w-0 flex-1 truncate">{task.title || t("task.newShort")}</span>
            {task.unread && <span className="size-1.5 shrink-0 rounded-full bg-accent" role="img" aria-label={t("task.unread")} />}
            <span className="shrink-0 text-[11px] tabular-nums">{threadUpdatedLabel(threadRecency(task), now)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
