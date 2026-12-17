// The team's Chief of Staff, chosen on the team header (UI-33, ui-plan 3.6;
// moved out of the bot's Permissions page). One Chief per team: picking a
// bot hands the role over (the server's setChiefOfStaff clears the old one);
// "No Chief" clears it. A bot whose engine cannot contact teammates cannot
// take the role, as in the bot's own settings.
import { Crown } from "lucide-react";
import type { Bot } from "@/state/store";
import { useAppSelector, useStoreDispatch } from "@/state/app-store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { TeamMapSection } from "@/lib/team-map";

export function ChiefPicker({ section, disabled, className }: { section: TeamMapSection<Bot>; disabled?: boolean; className?: string }) {
  const dispatch = useStoreDispatch();
  const instances = useAppSelector((state) => state.instances);
  const bots = [...section.chiefs, ...section.members];
  const chief = section.chiefs[0];
  if (!bots.length) return null;
  const canCoordinate = (bot: Bot) => instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.capabilities?.agentsMcp === true;
  const choose = (id: string) => {
    if (!id) {
      if (chief) dispatch({ type: "updateBot", botId: chief.id, patch: { chiefOfStaff: false } });
      return;
    }
    if (id !== chief?.id) dispatch({ type: "updateBot", botId: id, patch: { chiefOfStaff: true } });
  };
  const label = t("canvas.chief.label", { team: section.name });
  return (
    <label title={label} className={cn("relative flex min-w-0 shrink items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-ink-secondary hover:bg-control hover:text-ink focus-within:outline-2 focus-within:outline-accent", className)}>
      <Crown size={12} className={cn("shrink-0", chief ? "text-warning" : "text-ink-secondary")} aria-hidden="true" />
      <span className="truncate">{chief?.name ?? t("canvas.chief.none")}</span>
      <select data-chief-picker={section.key} aria-label={label} value={chief?.id ?? ""} disabled={disabled}
        onChange={(event) => choose(event.target.value)}
        className="absolute inset-0 w-full cursor-pointer opacity-0 disabled:cursor-default">
        <option value="">{t("canvas.chief.none")}</option>
        {bots.map((bot) => {
          const able = bot.id === chief?.id || canCoordinate(bot);
          return <option key={bot.id} value={bot.id} disabled={!able}>{able ? bot.name : t("canvas.chief.cannot", { name: bot.name })}</option>;
        })}
      </select>
    </label>
  );
}
