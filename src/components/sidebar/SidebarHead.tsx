import { OrganizationIdentity } from "../OrganizationIdentity";
import { Search } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { saveSidebarWidth } from "@/lib/sidebar-preferences";
import { ATTENTION_SECTION_ID, PINNED_THREADS_SECTION_ID } from "@/lib/sidebar-layout";
import { DesktopWorkspaceSwitcher } from "../DesktopWorkspaceSwitcher";
import { attentionJumpAction, attentionUnpinAction } from "../SidebarBotActivity";
import { SidebarAttentionPanel } from "../SidebarAttentionPanel";
import { NeedsYouRow } from "../needs-you/NeedsYouTray";
import { SidebarPinnedThreadsPanel } from "../SidebarPinnedThreadsPanel";
import { PinnedBotRoster } from "./PinnedBots";
import { SidebarHealthNotice } from "./SidebarHealthNotice";
import { WorkModeSwitch } from "./WorkModeSwitch";
import type { SidebarController } from "./useSidebarController";

export function renderSidebarHeadPanels(s: SidebarController) {
  const {
    state, dispatch, now, cloudOwner, endHowTo, attentionPinned, setAttentionPinned, query, setQuery, density,
    pinnedCircles, universalPins, layoutInteractive, sectionCollapsed, toggleSection, attention,
    pinnedThreads, botRow, pinnedBots,
  } = s;
  return (
    <>
      {density === "icons" && <DesktopWorkspaceSwitcher compact cloudHome={state.config?.cloudHome === true} owner={cloudOwner} howTo={state.cloudHowTo} onMenuClosed={endHowTo} />}
      <OrganizationIdentity compact={density === "icons"} />
      <SidebarHealthNotice density={density} />
      <WorkModeSwitch density={density} />
      {/* Search */}
      <div className={cn("pt-1 pb-3", density === "icons" ? "hidden" : "px-3")}>
        <div className="flex items-center gap-2 rounded-md border border-hairline/40 bg-inset/40 px-2.5 py-1.5 focus-within:border-focus">
          <Search size={14} className="text-ink-secondary" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setQuery("")}
            placeholder={t("sidebar.search")}
            aria-label={t("sidebar.searchAria")}
            className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
        </div>
      </div>

      <NeedsYouRow icon={density === "icons"} />

      {universalPins && pinnedBots.length > 0 && (
        <div
          data-sidebar-universal-pins=""
          // vh, not %: inside the glass head a percentage has no height to
          // resolve against and would stop capping the list.
          className="max-h-[min(40vh,280px)] shrink-0 overflow-y-auto border-b border-hairline/40 px-2 pb-2"
        >
          {density !== "icons" && !pinnedCircles && (
            <div className="px-2 pb-1 pt-1 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("sidebar.section.pinned")}
            </div>
          )}
          <PinnedBotRoster
            bots={pinnedBots}
            density={density}
            circles={pinnedCircles}
            row={botRow}
          />
        </div>
      )}

      {attentionPinned && density !== "icons" && (
        <SidebarAttentionPanel
          entries={attention}
          density={density}
          onUnpin={() => setAttentionPinned(false)}
          onJump={(entry) => dispatch(attentionJumpAction(entry))}
          collapsed={sectionCollapsed(ATTENTION_SECTION_ID)}
          onToggle={layoutInteractive ? () => toggleSection(ATTENTION_SECTION_ID) : undefined}
        />
      )}

      {density !== "icons" && (
        <SidebarPinnedThreadsPanel
          entries={pinnedThreads}
          density={density}
          now={now}
          onJump={(entry) => dispatch(attentionJumpAction(entry))}
          onUnpin={(entry) => dispatch(attentionUnpinAction(entry))}
          collapsed={sectionCollapsed(PINNED_THREADS_SECTION_ID)}
          onToggle={layoutInteractive ? () => toggleSection(PINNED_THREADS_SECTION_ID) : undefined}
        />
      )}
    </>
  );
}

export function renderSidebarResizeHandle(s: SidebarController) {
  const {
    sidebarRef, defaultWidth, sidePanelOpen, maxSidebarWidth, sidebarWidth, setSidebarWidth,
    widthRef, setResizing, resizeTo, finishResize, windowNoDragStyle,
  } = s;
  return (
    <div
      role="separator"
      aria-label={t("sidebar.resize")}
      aria-orientation="vertical"
      aria-valuemin={240}
      aria-valuemax={maxSidebarWidth}
      aria-valuenow={Math.min(sidebarWidth ?? defaultWidth, maxSidebarWidth)}
      tabIndex={0}
      data-sidebar-resize
      className="absolute inset-y-0 -right-1 z-20 hidden w-2 cursor-col-resize touch-none hover:bg-accent/20 focus-visible:bg-accent/30 md:block"
      style={windowNoDragStyle}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setResizing(true);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const next = resizeTo(event.clientX - (sidebarRef.current?.getBoundingClientRect().left ?? 0));
        if (next !== null) event.currentTarget.setAttribute("aria-valuenow", String(next));
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) finishResize();
      }}
      onPointerCancel={finishResize}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const limit = sidePanelOpen ? defaultWidth : Math.min(480, window.innerWidth - 320);
        const next = resizeTo(Math.min(widthRef.current ?? defaultWidth, limit) + (event.key === "ArrowRight" ? 16 : -16));
        if (next === null) return;
        setSidebarWidth(next);
        saveSidebarWidth(next);
      }}
    />
  );
}
