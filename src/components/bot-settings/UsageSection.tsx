// A bot's Usage in its settings (UI-55): one line of what it has spent, and
// the way to the one Usage page (Settings, You and account), where every
// bot's figures and the plan's allowance are. It used to be a second usage
// page with its own table; now every Usage entry point leads to the same
// page. Opening it closes this panel: the page is app-wide.
import { type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { botUsage, formatUsageTokens, formatUsd, hasFiniteCost, usageDetail } from "@/lib/usage";
import { useStoreActions } from "@/state/app-store";

/** "Pepper so far: $1.20 over 14 replies." in the figures the page shows. */
export function botUsageLine(bot: Pick<Bot, "name" | "tasks">): string {
  const usage = botUsage(bot);
  if (usage.turns === 0) return t("usage.bot.empty");
  const one = usage.turns === 1;
  return hasFiniteCost(usage.costUsd)
    ? t(one ? "usage.bot.lineOne" : "usage.bot.line", { name: bot.name, cost: formatUsd(usage.costUsd), turns: usage.turns })
    : t(one ? "usage.bot.lineTokensOne" : "usage.bot.lineTokens", { name: bot.name, tokens: formatUsageTokens(usage), turns: usage.turns });
}

export function UsageSection({ bot }: { bot: Bot }) {
  const { dispatch } = useStoreActions();
  const usage = botUsage(bot);
  return (
    <div className="rounded-xl bg-card p-4">
      <p data-bot-usage-line="" className="text-[13px] text-ink" title={usage.turns ? usageDetail(usage) : undefined}>{botUsageLine(bot)}</p>
      <p className="mt-1 text-[12px] text-ink-secondary">{t("usage.bot.where")}</p>
      <button
        type="button"
        data-open-usage=""
        onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })}
        className="mt-3 rounded-lg bg-control px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised-hover"
      >
        {t("usage.open")}
      </button>
    </div>
  );
}
