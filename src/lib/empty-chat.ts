// M12: a new chat opens on its empty state, not on a greeting the bot never
// said. The empty state offers a few things to ask; choosing one puts it in
// the message box to edit or send, never sends it. K2's suggested next
// prompt (lib/next-prompt.ts) follows the same rule through the same path.
import { appendComposerDraft } from "./drafts";
import { t } from "./i18n";
import { focusMessageBox } from "./message-box-focus";

/** Something to ask that the message box offers without sending. */
export interface ComposerSuggestion {
  /** The words on the chip, or the ghost in the box. */
  label: string;
  /** What goes into the message box. */
  text: string;
}

export type EmptyChatSuggestion = ComposerSuggestion;

/** Put a suggestion into a conversation's message box, caret at the end,
 * ready to edit or send. Never sends it. */
export function takeSuggestion(draftId: string, suggestion: ComposerSuggestion): void {
  appendComposerDraft(draftId, suggestion.text);
  requestAnimationFrame(() => focusMessageBox());
}

/** Three things to ask a bot, from its role where it has one. `/setup` is
 * offered only where the bot's engine can run it (the agents tools). */
export function emptyChatSuggestions(bot: { title?: string }, options: { setup: boolean }): EmptyChatSuggestion[] {
  const role = bot.title?.trim();
  const ask = role ? t("chat.empty.suggest.role", { role }) : t("chat.empty.suggest.help");
  const suggestions: EmptyChatSuggestion[] = [{ label: ask, text: ask }];
  if (options.setup) suggestions.push({ label: t("chat.empty.suggest.setup"), text: "/setup " });
  const plan = t("chat.empty.suggest.plan");
  suggestions.push({ label: plan, text: plan });
  if (!options.setup) {
    const explain = t("chat.empty.suggest.explain");
    suggestions.push({ label: explain, text: explain });
  }
  return suggestions;
}
