import { t } from "@/lib/i18n";
import { routingSpineRunning } from "@/lib/feature-flags";
import type { Bot } from "@/state/store";

/** While model routing runs, a bot has no model of its own (A6): each
 * conversation gets its own, picked at its first message. A bot's threads
 * say so on the wire (modelRouting); a bot not made yet is routed whenever
 * routing runs. The lead keeps its own model, so its threads carry no
 * routing and it keeps the model setting. */
export function botModelRouted(bot: Pick<Bot, "tasks">, config: Parameters<typeof routingSpineRunning>[0], draft: boolean): boolean {
  if (draft) return routingSpineRunning(config);
  return bot.tasks?.some((task) => task.modelRouting !== undefined) === true;
}

/** Shown in a bot's settings and the new-bot dialog in place of the model
 * choice while model routing picks each conversation's model. */
export function RoutedModelNotice({ name, className }: { name: string; className?: string }) {
  return (
    <div data-routed-model-notice role="note" className={className ?? "rounded-xl bg-card p-4"}>
      <div className="text-[15px] font-medium text-ink">{t("botSettings.routedModel.title")}</div>
      <p className="mt-1 text-[13px] text-ink-secondary">{t("botSettings.routedModel.body", { name: name.trim() || t("botSettings.routedModel.thisBot") })}</p>
      <p className="mt-1 text-[13px] text-ink-secondary">{t("botSettings.routedModel.kept")}</p>
    </div>
  );
}
