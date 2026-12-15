// A bot's conversations (its threads) as the person moves between them (SB1):
// which ones are recent, and what archiving the open one leaves on screen.
import type { Action, Bot, Task } from "@/state/store";
import { orderedThreadList } from "@/components/SidebarThreadRow";

type ThreadOwner = Pick<Bot, "id" | "threadId" | "tasks">;

/** The bot's other conversations a person can go back to, newest first:
 * not archived, not a routine run's, not the one open. */
export function recentConversations(bot: ThreadOwner, limit: number): Task[] {
  const others = (bot.tasks ?? []).filter((task) =>
    task.threadId !== bot.threadId && task.archivedAt === undefined && !task.routineRunId);
  return orderedThreadList(others).slice(0, limit);
}

/** The open conversation's title, or null when the bot has no thread list
 * (an older server). */
export function openConversationTitle(bot: ThreadOwner): string | null {
  const task = bot.tasks?.find((entry) => entry.threadId === bot.threadId);
  return task ? task.title : null;
}

/** Archive the open conversation and open the most recent other one, or a
 * new one when there is none, so the chat never shows an archived thread. */
export function archiveOpenConversation(dispatch: (action: Action) => void, bot: ThreadOwner): void {
  const archived = bot.threadId;
  const next = recentConversations(bot, 1)[0];
  if (next) dispatch({ type: "switchTask", botId: bot.id, threadId: next.threadId });
  else dispatch({ type: "newTask", botId: bot.id });
  dispatch({ type: "updateTask", botId: bot.id, threadId: archived, patch: { archivedAt: Date.now() } });
}
