// The first message (UI-53): the first bot's empty chat greets the person
// and offers two "Try this" tasks. The greeting is part of the empty state,
// not a message: nothing is added to the transcript that the bot never said
// (M12). A task puts its words in this chat's message box and never sends.
import { useEffect, useRef } from "react";
import { BotAvatar } from "../Avatar";
import { takeSuggestion } from "@/lib/empty-chat";
import { FIRST_TASKS_HINT, firstTasks, firstTasksDue } from "@/lib/first-tasks";
import { t } from "@/lib/i18n";
import { hintSeenPatch } from "@/lib/onboarding";
import { threadPanelMode } from "@/lib/right-panel";
import { useThreadChanges } from "@/state/changes";
import type { Bot } from "@/state/store";
import { request } from "@/lib/api";
import { configRoutes } from "../../../shared/api/config";
import { useAppSelector, shallowEqual, useStoreActions } from "@/state/app-store";

/** Whether this bot's empty chat shows the first tasks. */
export function useFirstTasksDue(bot: Pick<Bot, "id">): boolean {
  const { record, bots } = useAppSelector((state) => ({ record: state.config?.onboarding, bots: state.bots }), shallowEqual);
  return firstTasksDue(record, bot.id, bots);
}

/** Saves the "first.tasks" hint once the first bot's chat has a message, so
 * empty chats go back to their usual suggestions. Once per mount; a failed
 * save leaves the cards for next time, which is the honest state. */
export function useFirstTasksDone(bot: Pick<Bot, "id">, hasMessages: boolean): void {
  const due = useFirstTasksDue(bot);
  const record = useAppSelector((state) => state.config?.onboarding);
  const { dispatch } = useStoreActions();
  const sent = useRef(false);
  useEffect(() => {
    if (!due || !hasMessages || sent.current) return;
    const patch = hintSeenPatch(record, FIRST_TASKS_HINT);
    if (!patch) return;
    sent.current = true;
    void request(configRoutes.put, { body: patch })
      .then((config) => dispatch({ type: "configStatus", config }))
      .catch(() => {
        sent.current = false;
      });
  }, [due, hasMessages, record, dispatch]);
}

export function FirstTasks({ bot }: { bot: Bot }) {
  // Code mode is a chat in a project folder; until Changes answers, Personal
  const changes = useThreadChanges(bot.threadId);
  const mode = threadPanelMode(changes.state.status === "ready" ? changes.state.changes : null);
  const tasks = firstTasks(bot.name, mode);
  const draftId = `bot:${bot.id}:${bot.threadId}`;
  return (
    <div data-first-tasks className="flex flex-1 flex-col justify-end gap-3 pb-2 pt-16">
      <div className="flex items-start gap-2.5">
        <BotAvatar bot={bot} state="idle" size={28} motion="none" motionKey={0} />
        <p className="max-w-[420px] rounded-2xl border border-composer-ring bg-composer px-3.5 py-2.5 text-[14px] text-ink">
          {t("firstTasks.greeting", { name: bot.name })}
        </p>
      </div>
      <div role="group" aria-label={t("firstTasks.label")} className="grid gap-2.5 sm:grid-cols-2">
        {tasks.map((task) => (
          <button
            key={task.title}
            type="button"
            onClick={() => takeSuggestion(draftId, { label: task.title, text: task.text })}
            className="rounded-xl border border-composer-ring bg-card px-3.5 py-3 text-left transition-colors hover:bg-raised"
          >
            <span className="block text-[11px] font-semibold uppercase tracking-wide text-accent-text">{t("firstTasks.tryThis")}</span>
            <span className="mt-1 block text-[13.5px] font-medium text-ink">{task.title}</span>
            <span className="mt-1 block text-[12.5px] text-ink-secondary">{task.detail}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
