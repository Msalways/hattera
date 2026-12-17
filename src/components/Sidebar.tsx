import { type CSSProperties } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { useSidebarController } from "./sidebar/useSidebarController";
import { renderSidebarTopRow } from "./sidebar/SidebarTopRow";
import { renderSidebarHeadPanels, renderSidebarResizeHandle } from "./sidebar/SidebarHead";
import { renderSidebarSections } from "./sidebar/SidebarSections";
import { renderSidebarFooter } from "./sidebar/SidebarFooter";
import { renderSidebarDialogs } from "./sidebar/SidebarDialogs";
import { nextSidebarRow, sidebarRows } from "@/lib/sidebar-roving";

export { ArchivedBotRow } from "./sidebar/ArchivedBots";
export { BotContextMenu, currentArchivableBot, botConfirmCopy, archivedDeleteAllCopy, BotDeleteMenuItem } from "./sidebar/BotContextMenu";
export type { BotConfirmKind } from "./sidebar/BotContextMenu";
export { BotListItem } from "./sidebar/BotListItem";
export { BotThreadList } from "./sidebar/BotThreadList";
export { GroupListItem, GroupThreadList } from "./sidebar/GroupRows";
export { PinnedBotCircle, PinnedCircleThreadSection } from "./sidebar/PinnedBots";
export { roomDeleteCopy } from "./sidebar/RoomContextMenu";
export { TeamMenuItems } from "./sidebar/TeamMenuItems";
export { botRowProps } from "./sidebar/botRow";
export type { BotRowProps } from "./sidebar/botRow";
export { MAC_TRAFFIC_LIGHT_CENTER_Y } from "./sidebar/shared";

export function Sidebar({ open, onClose, collapseToIcons = false }: {
  open: boolean;
  onClose: () => void;
  /** Show the avatar rail regardless of the saved density: a side panel is
   * open and the window cannot seat the full sidebar, the chat and the
   * panel (App decides). The saved choice is untouched and returns when the
   * panel closes or the window grows. */
  collapseToIcons?: boolean;
}) {
  const s = useSidebarController({ open, onClose, collapseToIcons });
  const { sidebarRef, density, defaultWidth, sidePanelOpen, widthRef, resizing, reorderAnnouncement } = s;

  return (
    <aside
      ref={sidebarRef}
      tabIndex={-1}
      aria-label={t("sidebar.aria")}
      data-native-view-overlay
      data-sidebar
      data-tour="sidebar"
      onClick={event => {
        // Selecting the current conversation does not change selectedId,
        // so the app's navigation effect alone cannot close the drawer.
        if (open && event.target instanceof Element && event.target.closest("button[data-sidebar-group-row], button[data-sidebar-thread-row], button[data-sidebar-bot-row], [data-sidebar-bot-row][role=button]")) onClose();
      }}
      onKeyDown={event => {
        // Custom bot rows handle activation themselves; native buttons
        // close through their click event after keyboard activation.
        if (open && (event.key === "Enter" || event.key === " ") && event.target instanceof Element && event.target.closest("[data-sidebar-bot-row][role=button]")) onClose();
        // Up and Down walk the conversation rows (SB3); Alt+arrows stay
        // the section headings' reorder.
        if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented) return;
        const next = nextSidebarRow(sidebarRows(event.currentTarget), event.target as Element, event.key);
        if (!next) return;
        event.preventDefault();
        next.focus();
        next.scrollIntoView?.({ block: "nearest" });
      }}
      style={{ "--sidebar-width": `${widthRef.current ?? defaultWidth}px` } as CSSProperties}
      className={cn(
        "relative flex h-full shrink-0 flex-col border-r border-hairline/40 bg-panel",
        resizing ? "transition-none" : "transition-[width] duration-200",
        density === "icons" ? "w-[80px]" : density === "compact" ? "w-[272px] md:w-[var(--sidebar-width)]" : "w-[320px] md:w-[var(--sidebar-width)]",
        sidePanelOpen ? density === "compact" ? "md:max-w-[272px]" : "md:max-w-[320px]" : "md:max-w-[calc(100vw-320px)]",
        // Below md only: the sidebar leaves the flow and slides in over the chat.
        // Scoped with max-md: rather than cancelled with md: on purpose — Tailwind
        // v4 emits the native `translate` property, and any value other than
        // `none` turns this element into a containing block for its `fixed`
        // descendants. Cancelling it with an `md:` prefix still emits a value, which
        // silently reparents NewRoomPanel's overlay and the "+" menu backdrop on
        // desktop.
        "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40",
        "max-md:transition-transform max-md:duration-200",
        open ? "max-md:translate-x-0" : "max-md:-translate-x-full",
      )}
    >
      {/* The bot list scrolls on under the head (top row, search, pinned
          panels) and the foot (places and profile), both liquid glass. The
          frame fills the sidebar, so the resize handle inside it still
          spans the sidebar's full height. */}
      <GlassScrollFrame className="flex-1">
      <GlassBar edge="top">
      {/* One top row: [traffic lights] [drag space] [server] [buttons].
          macOS owns inset traffic lights; Linux/Windows use native chrome.
          On macOS the row is twice the lights' centre line tall, so
          items-center puts every control on that line. The server switcher
          sits at the right, just left of the buttons, so the left stays an
          empty drag region clear of the lights; where the row is too tight
          for its name and a visible gap, it shows icon + chevron only, and
          the buttons never wrap. The row is `relative` so the switcher's
          error note hangs inside the sidebar.
          The icons rail is too narrow for a row and stacks instead, server
          switcher underneath. */}
      {renderSidebarTopRow(s)}

      {renderSidebarHeadPanels(s)}
      </GlassBar>

      {density !== "icons" && renderSidebarResizeHandle(s)}

      {/* Bot list */}
      {renderSidebarSections(s)}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {reorderAnnouncement}
      </p>

      {renderSidebarFooter(s)}
      </GlassScrollFrame>

      {renderSidebarDialogs(s)}
    </aside>
  );
}
