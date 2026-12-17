// The first message (UI-53, artboard approved 2026-12-17): where every path
// through onboarding ends. The first bot's empty chat greets the person and
// offers two "Try this" tasks. A task only fills the message box, caret at
// the end, ready to edit or send; it never sends by itself.
//
// Personal mode: a task that shows a permission card early, and one that
// shows routines. Code mode (a chat in a project folder, threadPanelMode):
// a pair for a codebase. Once the person has sent a first message anywhere,
// the hint "first.tasks" is saved and empty chats go back to their usual
// suggestions (M12).
import { t } from "./i18n";
import type { OnboardingStatus } from "./onboarding";

export const FIRST_TASKS_HINT = "first.tasks";

/** One "Try this" card: what it says, and what goes into the message box. */
export interface FirstTask {
  title: string;
  detail: string;
  text: string;
}

/** The two first tasks for a bot, in the chat's mode. */
export function firstTasks(botName: string, mode: "personal" | "code"): [FirstTask, FirstTask] {
  const name = botName.trim();
  if (mode === "code") {
    return [
      { title: t("firstTasks.code.explain.title"), detail: t("firstTasks.code.explain.detail", { name }), text: t("firstTasks.code.explain.text") },
      { title: t("firstTasks.code.test.title"), detail: t("firstTasks.code.test.detail", { name }), text: t("firstTasks.code.test.text") },
    ];
  }
  return [
    { title: t("firstTasks.personal.tidy.title"), detail: t("firstTasks.personal.tidy.detail", { name }), text: t("firstTasks.personal.tidy.text") },
    { title: t("firstTasks.personal.brief.title"), detail: t("firstTasks.personal.brief.detail", { name }), text: t("firstTasks.personal.brief.text") },
  ];
}

/** Whether an empty chat greets and offers the first tasks: the welcome
 * flow has ended (finished or skipped), no first message has been sent since
 * (the hint is not saved yet), and this is the bot the flow named, the first
 * one in the sidebar. Never on a guess: no record, no first tasks. */
export function firstTasksDue(
  record: Pick<OnboardingStatus, "completedAt" | "hintsSeen"> | undefined,
  botId: string,
  bots: ReadonlyArray<{ id: string; hidden?: boolean }>,
): boolean {
  if (!record?.completedAt) return false;
  if ((record.hintsSeen ?? []).includes(FIRST_TASKS_HINT)) return false;
  return bots.find((bot) => !bot.hidden)?.id === botId;
}
