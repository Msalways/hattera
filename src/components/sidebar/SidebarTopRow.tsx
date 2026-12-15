import { Activity, Archive, Bot as BotIcon, FolderPlus, Library, MessageSquarePlus, PanelLeftClose, PanelLeftOpen, Pin, PinOff, Plus, Search, Users } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { openCommandPalette } from "../CommandPalette";
import { DesktopWorkspaceSwitcher } from "../DesktopWorkspaceSwitcher";
import { attentionHasRunningWork, attentionJumpAction, attentionTriggerLabel, AttentionThreadRows } from "../SidebarBotActivity";
import { ShortcutHint } from "../ShortcutHint";
import { brand } from "@/lib/brand";
import { MAC_TRAFFIC_LIGHT_CENTER_Y } from "./shared";
import type { SidebarController } from "./useSidebarController";

export function renderSidebarTopRow(s: SidebarController) {
  const {
    state, dispatch, cloudOwner, endHowTo, remoteClient, importReturnRef, setNewTeam, setPlusOpen, plusMotion,
    advanced, setAttentionOpen, attentionMotion, attentionPinned, setAttentionPinned, setNewRoom,
    setNewChatOpen, setTeamLibraryOpen, setArchivedBotsOpen, density, toggleCollapsed, attentionMenuRef,
    plusMenuRef, macInset, browser, windowDragStyle, windowNoDragStyle, archivedBots, attention,
    collapseToIcons,
  } = s;
  return (
    <div
      data-sidebar-top-row
      className={cn(
        "flex items-center",
        density === "icons" ? "flex-col gap-1 px-2 pt-3.5 pb-1" : "relative pl-4 pr-2",
        density !== "icons" && !macInset && "h-12",
      )}
      style={density !== "icons" && macInset ? { ...windowDragStyle, height: MAC_TRAFFIC_LIGHT_CENTER_Y * 2 } : windowDragStyle}
    >
      {macInset ? (
        // The lights span 16-76px on macOS 26; from the row's 16px inset this
        // ends 12px past them, so nothing clickable starts before 88px.
        <div aria-hidden="true" data-traffic-light-space className={density === "icons" ? "h-5 w-full" : "w-[72px] shrink-0"} />
      ) : browser ? (
        <div className={cn("flex shrink-0 items-center gap-2", density !== "icons" && "mr-3")}>
          <img src={brand().logo ?? "/hattera-mark.svg"} alt="" className="size-8" />
          {density !== "icons" && <span className="text-[19px] font-semibold tracking-[-0.03em] text-ink">{brand().name}</span>}
        </div>
      ) : null}
      {density !== "icons" && (
        // Everything between the lights and the buttons; the switcher's
        // pill reads this slot's width (container `sidebar-top`). Once the
        // slot can hold a truncated name (96px), a 24px drag gap stays and
        // the name ellipsizes inside the 140px cap. Narrower than that, the
        // name hides and the spacer may shrink to nothing. On macOS at
        // 320px the slot is about 121px in Advanced and 189px in Simple.
        <div data-sidebar-top-slot className="@container/sidebar-top flex min-w-0 flex-1 items-center">
          {/* Empty, so it stays a drag region; it takes the slack, which
              keeps the switcher beside the buttons. The 24px floor applies
              only while the name is showing, so a 240px sidebar can still
              fit icon and chevron. */}
          <div data-sidebar-top-spacer className="min-w-0 flex-1 @min-[96px]/sidebar-top:min-w-6" />
          {/* Gives way first when the row is tight; only the switcher's own
              button opts out of the drag region. */}
          <div data-sidebar-top-switcher className="flex min-w-0 max-w-[140px] items-center">
            <DesktopWorkspaceSwitcher inline cloudHome={state.config?.cloudHome === true} owner={cloudOwner} howTo={state.cloudHowTo} onMenuClosed={endHowTo} />
          </div>
        </div>
      )}
      <div
        data-sidebar-top-buttons
        className={cn("relative flex shrink-0 items-center", density === "icons" ? "flex-col gap-1" : "ml-0.5 gap-0.5")}
        style={windowNoDragStyle}
      >
        {/* Fold to avatars and back, in every mode (SB6), also with ⌘B. */}
        {!collapseToIcons && <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={density === "icons" ? t("sidebar.density.expand") : t("sidebar.density.collapseAria")}
          className={cn(
            "flex items-center justify-center text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
            // In the phone drawer folding means nothing: the drawer closes.
            density === "icons" ? "size-[46px] shrink-0 rounded-xl" : "size-8 rounded-md max-md:hidden",
          )}
          title={density === "icons" ? t("sidebar.density.expand") : t("sidebar.density.collapse")}
        >
          {density === "icons" ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={17} />}
        </button>}
        {/* The rail hides the search box, so it gets the ⌘K switcher instead. */}
        {density === "icons" && <button
          type="button"
          onClick={openCommandPalette}
          aria-label={t("sidebar.searchAria")}
          title={t("sidebar.searchAria")}
          className="flex size-[46px] shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          <Search size={20} strokeWidth={2} />
        </button>}
        {advanced && <div ref={attentionMenuRef} className={density === "icons" ? "relative" : "contents"}>
          <button
            type="button"
            onClick={() => setAttentionOpen((o) => !o)}
            aria-label={attentionTriggerLabel(attention.length)}
            title={attentionTriggerLabel(attention.length)}
            className={cn(
              "relative flex items-center justify-center text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
              density === "icons" ? "size-[46px] shrink-0 rounded-xl" : "size-8 rounded-md",
            )}
          >
            <Activity size={density === "icons" ? 20 : 17} strokeWidth={2} />
            {attention.length > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-accent px-0.5 text-[9.5px] font-semibold leading-4 text-ink">{attention.length > 9 ? "9+" : attention.length}</span>
            )}
            {attentionHasRunningWork(attention) && (
              <span data-header-activity="" className="absolute bottom-0.5 right-0.5 size-1.5 rounded-full bg-success" aria-hidden="true" />
            )}
          </button>
          {attentionMotion.shown && (
            <>
              <div className={cn(
                "absolute top-full z-40 mt-1 overflow-hidden rounded-xl border border-hairline/50 bg-menu py-1.5 shadow-2xl shadow-black/60",
                density === "icons" ? "left-0" : "right-0",
                density === "icons" ? "w-72" : density === "compact" ? "w-60 md:w-[min(240px,calc(var(--sidebar-width)_-_32px))]" : "w-72 md:w-[min(288px,calc(var(--sidebar-width)_-_32px))]",
                attentionMotion.className,
              )} {...attentionMotion.exitProps}>
                <div className="flex items-center gap-1 pb-1 pl-3.5 pr-2 pt-1.5">
                  <span className="flex-1 text-[13px] font-medium text-ink">{t("attention.title")}</span>
                  <button
                    type="button"
                    onClick={() => setAttentionPinned(!attentionPinned)}
                    aria-label={t(attentionPinned ? "attention.unpin" : "attention.pin")}
                    title={t(attentionPinned ? "attention.unpin" : "attention.pin")}
                    className="flex size-6 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                  >
                    {attentionPinned ? <PinOff size={14} /> : <Pin size={14} />}
                  </button>
                </div>
                {attention.length === 0 ? (
                  <div className="px-3.5 py-2.5 text-[13px] text-ink-secondary">{t("attention.empty")}</div>
                ) : (
                  <AttentionThreadRows entries={attention} onJump={(entry) => { setAttentionOpen(false); dispatch(attentionJumpAction(entry)); }} />
                )}
              </div>
            </>
          )}
        </div>}
        {/* `contents` keeps the popover anchored to the header row */}
        <div ref={plusMenuRef} className="contents">
        <button
          ref={importReturnRef}
          onClick={() => setPlusOpen((o) => !o)}
          aria-label={remoteClient ? t("sidebar.new") : t("sidebar.newOrShare")}
          className={cn(
            "flex items-center justify-center text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
            density === "icons" ? "size-[46px] shrink-0 rounded-xl" : "size-8 rounded-md",
          )}
          title={remoteClient ? t("sidebar.new") : t("sidebar.newOrShare")}
        >
          <Plus size={density === "icons" ? 20 : 17} strokeWidth={2} />
        </button>
        {plusMotion.shown && (
          <>
            <div className={cn(
              "absolute top-full z-40 mt-1 w-52 overflow-hidden rounded-xl border border-hairline/50 bg-menu py-1.5 shadow-2xl shadow-black/60",
              density === "icons" ? "left-0" : "right-0",
              plusMotion.className,
            )} {...plusMotion.exitProps}>
              <button
                onClick={() => {
                  setPlusOpen(false);
                  setNewChatOpen(true);
                }}
                className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
              >
                <MessageSquarePlus size={16} className="text-ink-secondary" />
                {t("sidebar.newChat.title")}
              </button>
              <button
                onClick={() => {
                  setPlusOpen(false);
                  dispatch({ type: "toggleNewBot", open: true });
                }}
                className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
              >
                <BotIcon size={16} className="text-ink-secondary" />
                <span className="flex-1">{t("sidebar.newBot")}</span>
                <ShortcutHint id="new-bot" />
              </button>
              <button
                onClick={() => {
                  setPlusOpen(false);
                  setNewRoom(true);
                }}
                className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
              >
                <Users size={16} className="text-ink-secondary" />
                {t("sidebar.newChannel.title")}
              </button>
              {!remoteClient && <button
                onClick={() => { setPlusOpen(false); setNewTeam(true); }}
                className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
              >
                <FolderPlus size={16} className="text-ink-secondary" /> {t("team.create")}
              </button>}
              {!remoteClient && <>
              <button
                onClick={() => {
                  setPlusOpen(false);
                  setTeamLibraryOpen(true);
                }}
                className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
              >
                <Library size={16} className="text-ink-secondary" />
                {t("sidebar.teamLibrary")}
              </button>
              {archivedBots.length > 0 && (
                <button
                  onClick={() => {
                    setPlusOpen(false);
                    setArchivedBotsOpen(true);
                  }}
                  className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
                >
                  <Archive size={16} className="text-ink-secondary" />
                  <span className="flex-1">{t("sidebar.archived.title")}</span>
                  <span className="text-[11.5px] text-ink-secondary">{archivedBots.length}</span>
                </button>
              )}
              </>}
            </div>
          </>
        )}
        </div>
      </div>
    </div>
  );
}
