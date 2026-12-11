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
// This file is the container: the hooks below run in the panel's original
// order, and the pieces in ./computer-panel/ render its parts.
import { lazy, Suspense } from "react";
import type { Bot } from "@/state/store";
import { ComputerFilesPane } from "./ComputerFilesPane";
import { cn } from "@/lib/cn";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { RoutinesSection } from "./bot-settings/RoutinesSection";
import { AndroidDevicePanel } from "./AndroidDevicePanel";
// The Data tab's code (and, behind it, vega-embed) loads the
// first time the tab opens, never with the app.
const DataPanel = lazy(() => import("./data/DataPanel").then((module) => ({ default: module.DataPanel })));
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { t } from "@/lib/i18n";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "./computer-panel/panel-types";
import { usePanelResize } from "./computer-panel/usePanelResize";
import { useComputerSelection } from "./computer-panel/useComputerSelection";
import { useComputerPanelState } from "./computer-panel/useComputerPanelState";
import { useResolveComputer } from "./computer-panel/useResolveComputer";
import { useScreenPreview } from "./computer-panel/useScreenPreview";
import { useComputerControl } from "./computer-panel/useComputerControl";
import { useBrowserSwitch } from "./computer-panel/useBrowserSwitch";
import { computerPlaceOptions } from "./computer-panel/place-options";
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
  // Docked flush under the Windows caption corner: drop the header 16px.
  const { padClass, dragProps } = useCaptionChrome();
  // The panel is a fixed column by default; a drag handle on its left edge
  // makes it wide enough to actually read a page in the Browser tab.
  const { panelWidth, onResizeStart, onResizeMove, onResizeEnd, separatorRef, separatorWidth, onSeparatorKeyDown } = usePanelResize();
  const selection = useComputerSelection(profileBot);
  const panelState = useComputerPanelState({ profileBot, ...selection });
  useResolveComputer({ profileBot, ...selection, ...panelState });
  const preview = useScreenPreview({ profileBot, ...selection, ...panelState });
  const controls = useComputerControl({ profileBot, ...selection, ...panelState });
  const browser = useBrowserSwitch({ profileBot, ...selection, ...panelState });
  const base = { profileBot, onOpenVmWorkspace, padClass, dragProps, ...selection, ...panelState, ...preview, ...controls, ...browser };
  const panel = { ...base, ...computerPlaceOptions(base) };
  const {
    state, dispatch, bot, localAutoWarningTarget, setLocalAutoWarningTarget, setResolvedComputerSelection, setPhase,
    panelView, botRoutines, cloudRoutineReady, dataRequest, androidConnected, androidStatus,
  } = panel;

  return (
    <>
    <aside
      className={cn(
        "animate-panel-in relative flex h-full shrink-0 flex-col border-l border-hairline/40 bg-panel",
        // Below md (a phone on remote access) the stored width would push the
        // chat to zero and run off the edge, so cover the window like the
        // settings and inspector panels. `!` beats the inline width.
        "max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full!",
      )}
      style={{ width: panelWidth }}
    >
      <div
        ref={separatorRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("computer.resizeAria")}
        aria-valuemin={PANEL_MIN_WIDTH}
        aria-valuemax={PANEL_MAX_WIDTH}
        aria-valuenow={separatorWidth ?? undefined}
        tabIndex={0}
        onKeyDown={onSeparatorKeyDown}
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
        className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/40 focus-visible:bg-accent/60 max-md:hidden"
      />
      {/* Header: tabs centred as a segmented pill; gear and close pinned to the edges. */}
      {/* ml-1.5 keeps the header's drag region clear of the resize handle,
          which comes first in the DOM (a later drag region wins). */}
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
      ) : panelView === "files" ? (
        <ComputerFilesPane bot={bot} />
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

    </aside>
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
