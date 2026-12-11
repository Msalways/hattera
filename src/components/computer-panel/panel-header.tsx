import { CalendarClock, Database, FolderOpen, Globe, Monitor, Settings, Smartphone, X } from "lucide-react";
import { isComputerPlace } from "@/lib/place";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { ComputerPanelModel } from "./model";

export function renderPanelHeader(panel: ComputerPanelModel) {
  const { advanced, androidConnected, dispatch, dragProps, livePlace, padClass, panelView, placeLive, selectPanelView, setError } = panel;
  const tabClass = (active: boolean) => cn(
    "flex items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] transition-colors",
    active ? "bg-raised text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
  );
  return (
    <div {...dragProps} className={cn("ml-1.5 py-3 pl-2.5 pr-4", padClass)}>
      <div className="relative flex min-h-7 items-center justify-center">
        {advanced && (
          <button
            onClick={() => {
              // Keep the panel/modal states exclusive at this entry point. That
              // removes the still-mounted Computer panel from the settings
              // dialog's focus path, and dismissing Settings returns directly
              // to the conversation that opened it.
              dispatch({ type: "toggleComputer", open: false });
              dispatch({ type: "toggleSettings", open: true, section: "access" });
            }}
            className="absolute left-0 top-1/2 -translate-y-1/2 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink"
            title={t("computer.botSettings")}
          >
            <Settings size={18} />
          </button>
        )}
        <div className="mx-9 flex min-w-0 flex-wrap justify-center gap-0.5 rounded-full bg-inset p-0.5" data-tour="computer-tabs" data-testid="computer-tabs" aria-label="Bot panel view">
          <button
            onClick={() => selectPanelView("computer")}
            aria-pressed={panelView === "computer"}
            className={tabClass(panelView === "computer")}
          >
            <Monitor size={13} /> {t("computer.tab.computer")}
            {placeLive && isComputerPlace(livePlace) && <span className="size-1.5 animate-pulse rounded-full bg-success" role="img" aria-label={t("place.live")} data-testid="computer-tab-live" />}
          </button>
          {advanced && (
          <button
            type="button"
            onClick={() => selectPanelView("routines")}
            aria-pressed={panelView === "routines"}
            className={tabClass(panelView === "routines")}
          ><CalendarClock size={13} />{t("computer.tab.routines")}</button>
          )}
          {advanced && androidConnected && (
          <button
            onClick={() => selectPanelView("android")}
            aria-pressed={panelView === "android"}
            className={tabClass(panelView === "android")}
          >
            <Smartphone size={13} /> {t("computer.tab.android")}
          </button>
          )}
          {(
          <button
            data-tour="computer-browser"
            onClick={() => {
              setError(null);
              selectPanelView("browser");
            }}
            aria-pressed={panelView === "browser"}
            className={tabClass(panelView === "browser")}
          >
            <Globe size={13} /> {t("computer.tab.browser")}
            {placeLive && livePlace === "browser" && <span className="size-1.5 animate-pulse rounded-full bg-success" role="img" aria-label={t("place.live")} data-testid="browser-tab-live" />}
          </button>
          )}
          <button
            type="button"
            data-tour="computer-data"
            onClick={() => selectPanelView("data")}
            aria-pressed={panelView === "data"}
            className={tabClass(panelView === "data")}
          >
            <Database size={13} /> {t("computer.tab.data")}
          </button>
          {!advanced && (
          <button
            type="button"
            onClick={() => selectPanelView("files")}
            aria-pressed={panelView === "files"}
            className={tabClass(panelView === "files")}
          >
            <FolderOpen size={13} /> {t("computer.tab.files")}
          </button>
          )}
        </div>
        <button
          onClick={() => dispatch({ type: "toggleComputer", open: false })}
          className="absolute right-0 top-1/2 -translate-y-1/2 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink"
          aria-label={t("computer.close")}
          title={t("computer.close")}
        >
          <X size={18} />
        </button>
      </div>
    </div>
  );
}
