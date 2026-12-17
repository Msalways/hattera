// The team map's List view (UI-33): the same live cards as rows, team by
// team, readable on a 390 px phone. Each team's header carries its Chief of
// Staff picker, as the Board's does.
import { memo } from "react";
import { Crown, Settings } from "lucide-react";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/app-store";
import type { TeamMapSection } from "@/lib/team-map";
import { t } from "@/lib/i18n";
import { BotAvatar } from "../Avatar";
import { PresenceRingMark } from "../sidebar/PresenceRingMark";
import { ChiefPicker } from "./ChiefPicker";
import { LiveLines, StatusWord, useTeamMapLive } from "./live";

/** One bot as a list row. Memoized like a Board card (UI-05). */
export const TeamMapRow = memo(function TeamMapRow({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const live = useTeamMapLive(bot);
  return (
    <li data-map-row={bot.id} className="flex items-start gap-3 rounded-xl border border-hairline/50 bg-card px-3 py-2.5">
      <button aria-label={t("canvas.openBotWork", { name: bot.name })} onClick={live.open}
        className="flex min-w-0 flex-1 items-start gap-3 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-accent">
        <span className="relative mt-0.5 flex shrink-0">
          <BotAvatar bot={bot} size={32} motion="none" motionKey={0} animated={false} />
          <PresenceRingMark ring={live.ring} failure={live.failure} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13.5px] font-semibold text-ink">{bot.name}</span>
            {bot.chiefOfStaff && <Crown size={12} className="shrink-0 text-warning" aria-label={t("chat.chiefOfStaff")} />}
            <span className="flex-1" />
            <StatusWord live={live} />
          </span>
          {bot.title && <span className="block truncate text-[11px] text-ink-secondary">{bot.title}</span>}
          <LiveLines live={live} className="mt-1" />
        </span>
      </button>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <button data-map-action="" onClick={live.open}
          className="max-w-[9rem] truncate rounded-md border border-hairline/50 px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-control focus-visible:outline-2 focus-visible:outline-accent">
          {live.action}
        </button>
        <button aria-label={t("canvas.editBot", { name: bot.name })} title={t("canvas.botSettings")}
          onClick={() => dispatch({ type: "toggleSettings", botId: bot.id, section: "identity", open: true })}
          className="flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent">
          <Settings size={13} />
        </button>
      </div>
    </li>
  );
});

export function TeamMapList({ sections, canManage }: { sections: TeamMapSection<Bot>[]; canManage: boolean }) {
  return (
    <div data-team-map-list="" className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
      <div className="mx-auto max-w-[760px] space-y-5">
        {sections.map((section) => {
          const bots = [...section.chiefs, ...section.members];
          return (
            <section key={section.key} aria-label={t("canvas.teamRegion", { name: section.name })}>
              <header className="mb-2 flex min-w-0 items-center gap-2">
                <h2 className="min-w-0 truncate text-[13px] font-semibold text-ink">{section.name}</h2>
                <span className="text-[11px] tabular-nums text-ink-secondary">{bots.length}</span>
                <span className="flex-1" />
                <ChiefPicker section={section} disabled={!canManage} className="max-w-[50%]" />
              </header>
              {bots.length ? (
                <ul className="space-y-2">{bots.map((bot) => <TeamMapRow key={bot.id} bot={bot} />)}</ul>
              ) : (
                <p className="rounded-xl border border-dashed border-hairline/70 px-4 py-3 text-[12px] text-ink-secondary">{t("canvas.listEmpty")}</p>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
