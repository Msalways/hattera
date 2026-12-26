// The bot's computer, in the right-side slot. Where it runs decides the
// whole flow: explicit cloud → provision the boat on open (idempotent) and preview
// via SSE frames or a ~4s screenshot poll. macOS local mode keeps the legacy
// in-panel capture. Linux local mode is an automation readiness state and its
// separate preview remains explicitly user-initiated. Auto only reads an
// existing Boat's state: opening this panel never creates, wakes, bootstraps
// or opens one. A conversation's selected surface owns its preview;
// its profile default owns lifecycle actions and the Works on picker.
// An inherited team Boat is shown as a shared resource, managed from Team map;
// it must never fall back to this host or become a private Cloud selection.
//
// This file is the Computer tab of the right panel (right-panel/RightPanel):
// the hooks below run in the panel's original order, and the pieces in
// ./computer-panel/ render its parts. The panel's frame, width and close
// button belong to the right panel.
import { lazy, Suspense } from "react";
import type { Bot } from "@/state/store";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { RoutinesSection } from "./bot-settings/RoutinesSection";
import { AndroidDevicePanel } from "./AndroidDevicePanel";
// The Data tab's code (and, behind it, vega-embed) loads the
// first time the tab opens, never with the app.
const DataPanel = lazy(() => import("./data/DataPanel").then((module) => ({ default: module.DataPanel })));
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { t } from "@/lib/i18n";
import { useComputerSelection } from "./computer-panel/useComputerSelection";
import { useComputerPanelState } from "./computer-panel/useComputerPanelState";
import { useResolveComputer } from "./computer-panel/useResolveComputer";
import { useScreenPreview } from "./computer-panel/useScreenPreview";
import { useComputerControl } from "./computer-panel/useComputerControl";
import { useBrowserSwitch } from "./computer-panel/useBrowserSwitch";
import { computerPlaceOptions } from "./computer-panel/place-options";
import { useModelNamesOf } from "@/state/model-names";
import { renderPanelHeader } from "./computer-panel/panel-header";
import { renderBrowserTab } from "./computer-panel/browser-tab";
import { renderScreenPreview } from "./computer-panel/screen-preview";
import { renderComputerActions } from "./computer-panel/computer-actions";
import { renderWorksOn } from "./computer-panel/works-on";

export function ComputerPanel({
  bot: profileBot,
  onOpenVmWorkspace,
}: {
  bot: Bot;
  onOpenVmWorkspace?: (botId: string) => void;
}) {
  // The right panel's tabs sit above this one, so its own header needs no
  // caption clearance; it is still a drag region for the window.
  const { dragProps } = useCaptionChrome();
  const selection = useComputerSelection(profileBot);
  const panelState = useComputerPanelState({ profileBot, ...selection });
  useResolveComputer({ profileBot, ...selection, ...panelState });
  const preview = useScreenPreview({ profileBot, ...selection, ...panelState });
  const controls = useComputerControl({ profileBot, ...selection, ...panelState });
  const browser = useBrowserSwitch({ profileBot, ...selection, ...panelState });
  const base = { profileBot, onOpenVmWorkspace, dragProps, ...selection, ...panelState, ...preview, ...controls, ...browser };
  const panel = { ...base, ...computerPlaceOptions(base, useModelNamesOf(base.state).sources.pool) };
  const {
    state, dispatch, bot, localAutoWarningTarget, setLocalAutoWarningTarget, setResolvedComputerSelection, setPhase,
    panelView, botRoutines, cloudRoutineReady, dataRequest, androidConnected, androidStatus,
  } = panel;

  return (
    <>
    <div className="flex min-h-0 flex-1 flex-col" data-computer-tab>
      {/* Header: Computer, Browser, Data (and Advanced's Routines, Android)
          as a segmented pill; the gear pinned to the left edge. */}
      {renderPanelHeader(panel)}

      {panelView === "routines" ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          <RoutinesSection key={bot.id} bot={bot} routines={botRoutines} runs={state.routineRuns} defaultRunOn={cloudRoutineReady ? "cloud" : "maus"} />
        </div>
      ) : panelView === "browser" ? (
        renderBrowserTab(panel)
      ) : panelView === "data" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Suspense fallback={<div className="flex flex-1 items-center justify-center text-[13px] text-ink-secondary" role="status">{t("data.loading")}</div>}>
            <DataPanel key={bot.id} bot={bot} requestedCard={dataRequest} />
          </Suspense>
        </div>
      ) : panelView === "android" && androidConnected ? (
        <div className="flex-1 overflow-y-auto px-4 pt-2">
          <AndroidDevicePanel status={androidStatus} />
        </div>
      ) : (
      <div className="flex-1 overflow-y-auto px-5 pb-5">
          {/* Screen preview */}
        {renderScreenPreview(panel)}

        {renderComputerActions(panel)}

        {renderWorksOn(panel)}
      </div>
      )}

    </div>
    <LocalComputerAutoWarning
      open={localAutoWarningTarget !== null}
      onCancel={() => setLocalAutoWarningTarget(null)}
      onConfirm={() => {
        const targetBotId = localAutoWarningTarget;
        setLocalAutoWarningTarget(null);
        if (!targetBotId) return;
        if (targetBotId === bot.id) {
          setResolvedComputerSelection(null);
          setPhase("checking");
        }
        dispatch({
          type: "updateBot",
          botId: targetBotId,
          patch: { computer: "local", acknowledgeLocalAuto: true },
        });
      }}
    />
    </>
  );
}
