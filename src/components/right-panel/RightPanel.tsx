// The right panel beside a bot's conversation (UI-11, docs ui-plan 3.2): one
// panel, the same tabs at every size; only its frame changes with the screen.
//
//   wide (1440 and up)  a column beside the chat, tabs with icon and label
//                       across the top, left edge drags from 380 to 680 px
//   laptop (1024+)      the same column, tabs as an icon strip with short
//                       labels down its left edge (the sidebar folds to icons)
//   tablet (768+)       a full-height drawer over the chat, dim backdrop
//   phone               a bottom sheet over the chat, pill tabs on top
//
// The frames are CSS breakpoints, not JS: the panel renders once and the
// stylesheet decides, so there is no flash of the wrong frame on load.
// UI-60: the phone sheet has peek, half and full heights (drag or tap its
// handle, arrow keys on it), kept on this device across reloads; Details
// rows open as their own pages there (DetailsTab).
import { BookOpen, Info, Monitor, SquareTerminal, Users, X, GitCompareArrows, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { Bot } from "@/state/store";
import { useAppSelector, useStoreActions } from "@/state/app-store";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { ComputerPanel, RemoteDesktopPanel, TerminalTab } from "@/components/lazy-screens";
import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH } from "@/components/computer-panel/panel-types";
import { usePanelResize } from "@/components/computer-panel/usePanelResize";
import { closesOverlayPanel, isPanelToggleShortcut, panelTabsFor, type PanelTab } from "@/lib/right-panel";
import { useWorkMode } from "@/lib/work-mode";
import { PHONE_SCREEN, RIGHT_PANEL_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { useReturnFocusToMessageBox } from "@/lib/message-box-focus";
import { SHEET_FRACTION, SHEET_TAP_SLOP_PX, draggedSheetPx, nextSheetHeight, readSheetHeight, settleSheetDrag, stepSheetHeight, writeSheetHeight, type SheetHeight } from "@/lib/panel-sheet";
import type { ChangesState } from "@/state/changes";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { DetailsTab } from "./DetailsTab";
import { LibraryTab } from "./LibraryTab";
import { ChangesTab } from "./ChangesTab";
import { HelpersTab } from "./HelpersTab";
import { PhoneTerminal } from "@/components/phone/PhoneTerminal";

const TAB_META: Record<PanelTab, { icon: LucideIcon; label: LocaleKey }> = {
  details: { icon: Info, label: "panel.tab.details" },
  library: { icon: BookOpen, label: "panel.tab.library" },
  computer: { icon: Monitor, label: "panel.tab.computer" },
  changes: { icon: GitCompareArrows, label: "panel.tab.changes" },
  terminal: { icon: SquareTerminal, label: "panel.tab.terminal" },
  helpers: { icon: Users, label: "panel.tab.helpers" },
};

// The laptop frame is `lg:max-[1440px]:` (from 1024 up to the wide frame).
// Written out in full in every class: Tailwind finds classes in the source
// text, so an interpolated prefix would never be generated.

export function RightPanel({ bot, remoteClient, onOpenVmWorkspace, changes, mode }: {
  bot: Bot;
  remoteClient: boolean;
  onOpenVmWorkspace?: (botId: string) => void;
  /** The chat's Changes (App reads them: they also decide the mode). */
  changes: { state: ChangesState; reload: () => void };
  /** Code mode (a chat in a project folder) adds Terminal; in a Personal
   * chat a URL naming it opens Details. Changes is always there (P4):
   * without a project folder it says why it is empty and what to do. */
  mode: "personal" | "code";
}) {
  const { dispatch } = useStoreActions();
  const storedTab = useAppSelector((state) => state.panelTab);
  // UI-21: Personal hides Changes and Terminal; a URL naming one opens Details.
  const workMode = useWorkMode();
  const tabs = panelTabsFor(mode, workMode);
  const tab = tabs.includes(storedTab) ? storedTab : tabs[0]!;
  // On a phone the Terminal tab is read-only (UI-61): the commands this
  // thread's bots ran and the ones waiting for the owner, never a shell
  // (no typing into a computer's shell from a phone, UI-08).
  const phone = useMediaQuery(PHONE_SCREEN, false);
  const { padClass, dragProps } = useCaptionChrome();
  const { panelWidth, onResizeStart, onResizeMove, onResizeEnd, separatorRef, separatorWidth, onSeparatorKeyDown } = usePanelResize();
  const id = useId();
  const tabRefs = useRef(new Map<PanelTab, HTMLButtonElement>());
  // On a phone the tab strip scrolls: keep the open tab in view.
  useEffect(() => {
    tabRefs.current.get(tab)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tab]);
  const close = () => dispatch({ type: "togglePanel", open: false });
  // P1: where the panel covers the chat (tablet drawer, phone sheet), Esc
  // closes it like any other drawer; closing hands the caret back to the
  // message box (C2).
  const overlay = !useMediaQuery(RIGHT_PANEL_INLINE, true);
  useEffect(() => {
    if (!overlay) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!closesOverlayPanel(event, overlay, event.target)) return;
      event.preventDefault();
      dispatch({ type: "togglePanel", open: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlay, dispatch]);
  useReturnFocusToMessageBox();
  const sheet = useSheetHeight(close);
  const select = (next: PanelTab) => dispatch({ type: "togglePanel", open: true, tab: next });

  // Arrow keys move between tabs (both orientations), Home and End jump.
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.indexOf(tab);
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    const target = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1) : step ? tabs[(index + step + tabs.length) % tabs.length] : undefined;
    if (!target) return;
    event.preventDefault();
    select(target);
    tabRefs.current.get(target)?.focus();
  };

  return (
    <>
      {/* Tablet and phone: the panel covers the chat; the backdrop closes it. */}
      <div aria-hidden onMouseDown={close} className="absolute inset-0 z-30 bg-black/30 lg:hidden" data-right-panel-backdrop />
      <aside
        data-right-panel
        aria-label={t("panel.aria", { name: bot.name })}
        data-sheet-height={sheet.height}
        style={{ "--panel-width": `${panelWidth}px`, "--sheet-height": sheet.cssHeight } as React.CSSProperties}
        className={cn(
          "z-40 flex flex-col bg-panel",
          // phone: a bottom sheet
          "max-md:motion-safe:animate-sheet-in max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:h-(--sheet-height) max-md:rounded-t-2xl max-md:border-t max-md:border-hairline/40 max-md:shadow-2xl",
          !sheet.dragging && "max-md:motion-safe:transition-[height] max-md:motion-safe:duration-200 max-md:motion-safe:ease-out",
          // tablet: a drawer from the right edge
          "md:motion-safe:animate-panel-in md:max-lg:absolute md:max-lg:inset-y-0 md:max-lg:right-0 md:max-lg:w-[min(440px,92vw)] md:max-lg:border-l md:max-lg:border-hairline/40 md:max-lg:shadow-2xl",
          // laptop and wide: a column beside the chat
          "lg:relative lg:h-full lg:w-(--panel-width) lg:shrink-0 lg:border-l lg:border-hairline/40",
          "lg:max-[1440px]:flex-row",
        )}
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
          className="group absolute inset-y-0 left-0 z-10 w-2 cursor-col-resize max-lg:hidden"
        >
          {/* P3: a short grip at mid-height says the edge can be dragged
              before the pointer finds it; hovering, dragging or focusing
              the edge lights the grip and the line along it. */}
          <span aria-hidden className="absolute inset-y-0 left-0 w-px bg-transparent transition-colors group-hover:bg-accent/50 group-focus-visible:bg-focus group-active:bg-accent/70" />
          <span aria-hidden data-panel-grip className="absolute left-0.5 top-1/2 h-9 w-1 -translate-y-1/2 rounded-full bg-hairline transition-colors group-hover:bg-accent/70 group-focus-visible:bg-focus group-active:bg-accent" />
        </div>
        {/* The phone sheet's handle: drag it to peek, half or full (pulled
            well below peek, the sheet closes), tap it for the next height,
            or use the arrow keys on it. */}
        <button
          type="button"
          data-sheet-handle
          aria-label={t("panel.sheet.handle", { height: t(SHEET_LABEL[sheet.height]) })}
          title={t("panel.sheet.handleHint")}
          {...sheet.handleProps}
          className="flex h-6 w-full shrink-0 touch-none items-center justify-center rounded-t-2xl focus-visible:outline-2 focus-visible:outline-focus md:hidden"
        >
          <span aria-hidden className="h-1 w-10 rounded-full bg-hairline" />
        </button>
        <div
          {...dragProps}
          className={cn(
            "@container flex shrink-0 items-center gap-1 border-b border-hairline/40 px-3 py-2",
            "lg:max-[1440px]:w-[68px] lg:max-[1440px]:flex-col lg:max-[1440px]:items-stretch lg:max-[1440px]:gap-1 lg:max-[1440px]:border-r lg:max-[1440px]:border-b-0 lg:max-[1440px]:px-1.5 lg:max-[1440px]:py-2",
            // ml-2 keeps the drag region clear of the resize handle.
            "lg:ml-2",
            padClass,
          )}
        >
          <button
            type="button"
            onClick={close}
            className={cn(
              "order-last ml-auto flex size-8 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink",
              "lg:max-[1440px]:order-first lg:max-[1440px]:mx-auto lg:max-[1440px]:mb-1",
            )}
            aria-label={t("panel.close")}
            title={t("panel.close")}
          >
            <X size={17} />
          </button>
          <div
            role="tablist"
            aria-label={t("panel.tabs")}
            onKeyDown={onTabKeyDown}
            className={cn("flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] max-md:rounded-full max-md:bg-inset max-md:p-0.5", "lg:max-[1440px]:flex-col lg:max-[1440px]:items-stretch")}
            data-right-panel-tabs
          >
            {tabs.map((name) => {
              const { icon: Icon, label } = TAB_META[name];
              const active = name === tab;
              return (
                <button
                  key={name}
                  ref={(node) => { if (node) tabRefs.current.set(name, node); else tabRefs.current.delete(name); }}
                  type="button"
                  role="tab"
                  id={`${id}-tab-${name}`}
                  aria-selected={active}
                  aria-controls={`${id}-panel`}
                  tabIndex={active ? 0 : -1}
                  data-panel-tab={name}
                  onClick={() => select(name)}
                  title={t(label)}
                  className={cn(
                    "flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] whitespace-nowrap transition-colors",
                    "max-md:rounded-full max-md:px-3 max-md:py-1",
                    "lg:max-[1440px]:flex-col lg:max-[1440px]:gap-0.5 lg:max-[1440px]:px-1 lg:max-[1440px]:py-2 lg:max-[1440px]:text-[11px]",
                    active ? "bg-raised font-medium text-ink" : "text-ink-secondary hover:bg-raised/60 hover:text-ink",
                  )}
                >
                  <Icon size={15} aria-hidden className={active ? "text-accent-text" : undefined} />
                  {/* A row of tabs across the top of a narrow panel has no room for
                      every word: the open tab keeps its own, the others show
                      their icon, and each keeps its name for a screen reader. */}
                  <span className={active ? undefined : "md:max-lg:@max-[600px]:sr-only min-[1440px]:@max-[600px]:sr-only"}>{t(label)}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div
          role="tabpanel"
          id={`${id}-panel`}
          aria-labelledby={`${id}-tab-${tab}`}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          data-right-panel-body={tab}
        >
          {tab === "details" ? (
            <DetailsTab key={`details:${bot.id}`} bot={bot} />
          ) : tab === "changes" ? (
            <ChangesTab key={`changes:${bot.threadId}`} bot={bot} state={changes.state} reload={changes.reload} />
          ) : tab === "library" ? (
            <LibraryTab key={`library:${bot.id}`} bot={bot} />
          ) : tab === "helpers" ? (
            <HelpersTab key={`helpers:${bot.threadId}`} bot={bot} />
          ) : tab === "terminal" ? (
            phone ? <PhoneTerminal key={`terminal:${bot.threadId}`} bot={bot} /> : <TerminalTab key={`terminal:${bot.threadId}`} bot={bot} />
          ) : remoteClient ? (
            <RemoteDesktopPanel key={`computer:${bot.id}`} bot={bot} />
          ) : (
            <ComputerPanel key={`computer:${bot.id}`} bot={bot} onOpenVmWorkspace={onOpenVmWorkspace} />
          )}
        </div>
      </aside>
    </>
  );
}

const SHEET_LABEL: Record<SheetHeight, LocaleKey> = {
  peek: "panel.sheet.peek",
  half: "panel.sheet.half",
  full: "panel.sheet.full",
};

/** The phone sheet's height: read from this device's preference, changed by
 * the handle, written back when it settles. While a finger drags, the sheet
 * follows it in px and snaps to the nearest height on release. */
function useSheetHeight(close: () => void) {
  const [height, setHeightState] = useState<SheetHeight>(readSheetHeight);
  const [dragPx, setDragPx] = useState<number | null>(null);
  const drag = useRef<{ y: number; moved: boolean } | null>(null);
  // A drag ends in a click on the same button; that click is not a tap.
  const swallowClick = useRef(false);
  const setHeight = (next: SheetHeight) => {
    setHeightState(next);
    writeSheetHeight(next);
  };
  const viewport = () => (typeof window === "undefined" ? 0 : window.innerHeight);
  const handleProps = {
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      drag.current = { y: event.clientY, moved: false };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const from = drag.current;
      if (!from) return;
      const delta = event.clientY - from.y;
      if (!from.moved && Math.abs(delta) < SHEET_TAP_SLOP_PX) return;
      from.moved = true;
      setDragPx(draggedSheetPx(height, delta, viewport()));
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
      const from = drag.current;
      drag.current = null;
      setDragPx(null);
      if (!from?.moved) return;
      swallowClick.current = true;
      const settled = settleSheetDrag(height, event.clientY - from.y, viewport());
      if (settled === "closed") close();
      else setHeight(settled);
    },
    onPointerCancel: () => {
      drag.current = null;
      setDragPx(null);
    },
    onClick: () => {
      if (swallowClick.current) {
        swallowClick.current = false;
        return;
      }
      setHeight(nextSheetHeight(height));
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      const direction = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
      if (!direction) return;
      event.preventDefault();
      setHeight(stepSheetHeight(height, direction));
    },
  };
  return {
    height,
    dragging: dragPx !== null,
    cssHeight: dragPx !== null ? `${dragPx}px` : `${Math.round(SHEET_FRACTION[height] * 100)}dvh`,
    handleProps,
  };
}

/** P1: ⌘\ (Ctrl+\) shows or hides the panel beside the open chat. Mounted
 * by the chat, so it works while the panel is closed too. */
export function usePanelToggleShortcut(): void {
  const { dispatch } = useStoreActions();
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!isPanelToggleShortcut(event)) return;
      event.preventDefault();
      dispatch({ type: "togglePanel" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dispatch]);
}
