import { CalendarClock, Check } from "lucide-react";
import { placeLabelKey } from "@/lib/place";
import { cn } from "@/lib/cn";
import { CloudBackendPicker } from "../CloudBackendPicker";
import { routineRunLabel, routineRunTone } from "@/lib/routine-display";
import { t } from "@/lib/i18n";
import type { ComputerPanelModel } from "./model";

export function renderWorksOn(panel: ComputerPanelModel) {
  const { profileBot, activeRoutineRun, advanced, bot, botRoutines, cloudBackend, dispatch, heldPin, liveTask, placeActionButton, placeOptions, selectPanelView, selectPlace, state, updateComputerSelection, worksOnView } = panel;

  return (
    <>
      {/* Computer source */}
      {advanced ? <>
        <div className="mt-4 rounded-xl bg-card p-4">
          <div className="text-[15px] font-medium text-ink">{t("computer.worksOn")}</div>
          <p className="mt-1 text-[12px] leading-5 text-ink-secondary">
            {t(state.config?.cloudHome ? "computer.worksOnHintCloudHome" : "computer.worksOnHint")}
          </p>
        <div role="group" aria-label={t("computer.destinationAria")} className="mt-3 grid auto-rows-fr grid-cols-2 gap-2">
          {placeOptions.map(({ mode, labelKey, descriptionKey, Icon, selected, managedBy, disabled, unavailableTitle, issue, view }) => (
            <button
              key={mode ?? "auto"}
              disabled={disabled}
              title={unavailableTitle}
              onClick={() => selectPlace(mode)}
              type="button"
              aria-pressed={selected}
              className={cn(
                "min-w-0 rounded-lg border px-2.5 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                selected
                  ? "border-accent/60 bg-accent/10 text-ink"
                  : "border-hairline/50 bg-panel/30 text-ink-secondary",
                disabled
                  ? "cursor-not-allowed"
                  : "hover:border-accent/40 hover:bg-control/60",
              )}
            >
              <span className="flex items-center gap-2 text-[12px] font-medium leading-4">
                {selected ? <Check size={14} className="shrink-0 text-accent" /> : <Icon size={14} className="shrink-0 text-ink-secondary" />}
                <span>{t(labelKey)}</span>
              </span>
              <span className="mt-1.5 block text-[11px] leading-4 text-ink-secondary">
                {managedBy ?? (issue ? view.short : t(descriptionKey))}
              </span>
            </button>
          ))}
        </div>
        {liveTask?.surface && (
          <p className="mt-2 text-[11.5px] leading-5 text-ink-secondary" data-testid="place-pinned-note">
            {t("place.pinnedNote", { place: t(placeLabelKey(liveTask.surface)) })}
          </p>
        )}
        <div className="mt-3 border-t border-hairline/40 pt-3 text-[11.5px] leading-5 text-ink-secondary" aria-live="polite" data-testid="place-line">
          {worksOnView.line}
          {placeActionButton(worksOnView, "mt-1 block font-medium text-accent hover:underline")}
        </div>
        {profileBot.computer === "cloud" && (
          <CloudBackendPicker
            compact
            value={cloudBackend}
            onChange={(backend) => updateComputerSelection({ cloudBackend: backend })}
          />
        )}
      </div>

      {/* A compact entry beneath the computer; the tab owns the full list. */}
      <button type="button" onClick={() => selectPanelView("routines")} className="mt-4 flex w-full items-start gap-3 rounded-xl bg-card p-4 text-left hover:bg-raised">
        <CalendarClock size={17} className="mt-0.5 shrink-0 text-accent" />
        <span className="min-w-0 flex-1">
          <span className="block text-[14px] font-medium text-ink">{t("computer.tab.routines")} <span className="ml-1 text-[11px] text-ink-secondary">{botRoutines.length}</span></span>
          <span className={cn("mt-1 block truncate text-[11.5px]", activeRoutineRun ? routineRunTone(activeRoutineRun) : "text-ink-secondary")}>{activeRoutineRun ? `${activeRoutineRun.routineName} · ${routineRunLabel(activeRoutineRun)}` : t("computer.routines.openTitle")}</span>
        </span>
        <span className="text-ink-secondary" aria-hidden="true">→</span>
      </button>
      </> : (
        <div className="mt-4 rounded-xl bg-card p-4" data-testid="where-works">
          <div className="text-[15px] font-medium text-ink">{t("computer.simple.whereWorks", { name: bot.name })}</div>
          <div role="group" aria-label={t("computer.destinationAria")} className="mt-3 grid grid-cols-3 gap-2">
            {placeOptions.map(({ mode, Icon, selected, disabled, unavailableTitle, simpleLabel, issue, view }) => (
              <button
                key={mode ?? "auto"}
                type="button"
                disabled={disabled}
                title={unavailableTitle}
                aria-pressed={selected}
                onClick={() => selectPlace(mode)}
                className={cn(
                  "flex min-w-0 flex-col items-center gap-1.5 rounded-lg border px-1.5 py-2.5 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                  selected
                    ? "border-accent/60 bg-accent/10 text-ink"
                    : "border-hairline/50 bg-panel/30 text-ink-secondary",
                  disabled ? "cursor-not-allowed opacity-50" : "hover:border-accent/40 hover:bg-control/60",
                )}
              >
                <Icon size={16} className={cn("shrink-0", selected ? "text-accent" : "text-ink-secondary")} aria-hidden="true" />
                <span className="w-full truncate text-[12px] font-medium leading-4">{simpleLabel}</span>
                {issue && <span className="w-full truncate text-[10.5px] leading-3 text-ink-secondary">{view.short}</span>}
              </button>
            ))}
          </div>
          <div className="mt-3 text-[11.5px] leading-5 text-ink-secondary" data-testid="place-line">
            {worksOnView.line}
            {placeActionButton(worksOnView, "mt-1 block font-medium text-accent hover:underline")}
          </div>
          {/* Simple has no composer chip, so a held pin is named here, in
              the grid's words, with the way back to the grid's choice. An
              auto pin gets no note: the person never set it. */}
          {heldPin && (
            <div className="mt-2 flex items-center gap-2">
              <p className="min-w-0 flex-1 text-[11.5px] leading-5 text-ink-secondary" data-testid="place-pinned-note">
                {t("place.pinnedNoteSimple", {
                  place: placeOptions.find(({ mode }) => mode === heldPin)?.simpleLabel ?? t(placeLabelKey(heldPin)),
                })}
              </p>
              {/* The server refuses a busy thread's place change (409). */}
              <button
                type="button"
                disabled={Boolean(bot.busy)}
                title={bot.busy ? t("place.busy") : undefined}
                onClick={() => dispatch({ type: "updateTask", botId: profileBot.id, threadId: profileBot.threadId, patch: { surface: null } })}
                className="shrink-0 rounded-md px-2 py-0.5 text-[11.5px] font-medium leading-5 text-accent-text transition-colors hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                data-testid="place-unpin"
              >
                {t("place.unpinSimple", {
                  place: placeOptions.find(({ selected }) => selected)?.simpleLabel ?? t(placeLabelKey(profileBot.computer ?? "auto")),
                })}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
