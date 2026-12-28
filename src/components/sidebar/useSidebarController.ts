import { track } from "@/lib/analytics";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useStore, visibleMessages, type Bot, type Group } from "@/state/store";
import { useHeldMenuMotion, useMenuMotion } from "../MenuMotion";
import { offByArchive, shortNames, switchOnAgain } from "@/lib/archived-bots";
import { t } from "@/lib/i18n";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { FOLDER_DRAG_TYPE } from "@/lib/folder-order";
import { useRelativeNow } from "../SidebarThreadRow";
import { loadCollapsedSections, loadSectionOrder, loadSidebarAttentionPinned, loadSidebarWidth, clampSidebarWidth, saveCollapsedSections, saveSectionOrder, saveSidebarAttentionPinned, saveSidebarWidth, setSidebarDensity, toggleCollapsedSection, useSidebarDensity, usePinnedCircles, useUniversalPins, type SidebarDensity } from "@/lib/sidebar-preferences";
import { BOT_CHATS_SECTION_ID, BOTS_SECTION_ID, CHANNELS_SECTION_ID, PINNED_SECTION_ID, mergeSectionOrder, moveSection, orderedSidebarSections, partitionSidebarBots, partitionSidebarGroups, placeSection, pinnedCircleThreadListVisible, sameSectionOrder, sidebarLayoutInteractive, sidebarSectionCollapsed, userSectionId, type SectionDropPlace } from "@/lib/sidebar-layout";
import { useCloudOwner } from "../CloudOwner";
import { useShowThreads } from "@/lib/thread-preferences";
import { crossBotAttentionThreads, crossBotPinnedThreads } from "../SidebarBotActivity";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { isSidebarToggle } from "@/lib/keyboard-shortcuts";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useWorkMode } from "@/lib/work-mode";
import { showsInMode } from "../../../shared/shows-in";
import { type BotConfirmKind, currentArchivableBot } from "./BotContextMenu";
import { botRowProps } from "./botRow";
import { type MenuState, preview, sectionLabel } from "./shared";

/** The sidebar's state, effects, handlers and derived lists, in the order the
 * sidebar has always called its hooks. The render helpers read from it. */
export function useSidebarController({ open, onClose, collapseToIcons }: { open: boolean; onClose: () => void; collapseToIcons: boolean }) {
  const { state, dispatch } = useStore();
  const workMode = useWorkMode();
  const now = useRelativeNow();
  const cloudOwner = useCloudOwner(state.config?.cloudHome === true);
  // The Show me how tip ends when the server menu it points at closes,
  // whatever was chosen (components/CloudHowTo.tsx); Add a Cloud… chosen
  // there shows as the dialog opened from it (cloud_dialog_shown).
  const endHowTo = useCallback(() => {
    track("cloud_howto", { result: "closed" });
    dispatch({ type: "cloudHowTo", open: false });
  }, [dispatch]);
  const showThreads = useShowThreads();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const { capabilities } = useDesktopCapabilities();
  const importReturnRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const [confirm, setConfirm] = useState<{ kind: BotConfirmKind; bot: Bot } | null>(null);
  const cancelConfirm = useCallback(() => setConfirm(null), []);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [sectionPicker, setSectionPicker] = useState<MenuState | null>(null);
  const [newTeam, setNewTeam] = useState(false);
  const [teamMenu, setTeamMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const teamMotion = useHeldMenuMotion(teamMenu);
  const teamMenuReturn = useRef<HTMLElement | null>(null);
  const closeTeamMenu = () => {
    (teamMenuReturn.current?.isConnected ? teamMenuReturn.current : sidebarRef.current)?.focus();
    setTeamMenu(null);
  };
  const renamedTeam = (oldName: string, newName: string) => {
    const replace = (ids: string[]) => [...new Set(ids.map(id => id === userSectionId(oldName) ? userSectionId(newName) : id))];
    setCollapsedSections(current => { const next = replace(current); saveCollapsedSections(next); return next; });
    setSectionOrder(current => { const next = replace(current); saveSectionOrder(next); return next; });
    requestAnimationFrame(() => {
      const header = [...(sidebarRef.current?.querySelectorAll<HTMLElement>("[data-section]") ?? [])]
        .find(element => element.dataset.section === newName);
      (header?.querySelector<HTMLElement>("button") ?? header ?? sidebarRef.current)?.focus();
    });
  };
  const [deletingTeam, setDeletingTeam] = useState<string | null>(null);
  const [teamDeletePending, setTeamDeletePending] = useState(false);
  const teamDeleteRunning = useRef(false);
  const [moveToTeam, setMoveToTeam] = useState<string | null>(null);
  const [renameTeam, setRenameTeam] = useState<string | null>(null);
  const [shareTeam, setShareTeam] = useState<string | null>(null);
  const [roomMenu, setRoomMenu] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const [roomSectionPicker, setRoomSectionPicker] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const [deletingRoomId, setDeletingRoomId] = useState<string | null>(null);
  const deletingRoom = deletingRoomId ? state.groups.find((g) => g.id === deletingRoomId) : undefined;
  const [plusOpen, setPlusOpen] = useState(false);
  const plusMotion = useMenuMotion(plusOpen);
  const advanced = useAdvancedMode();
  const [attentionOpen, setAttentionOpen] = useState(false);
  const attentionMotion = useMenuMotion(attentionOpen);
  const [attentionPinned, setAttentionPinnedState] = useState(() => loadSidebarAttentionPinned());
  const setAttentionPinned = (pinned: boolean) => {
    setAttentionPinnedState(pinned);
    saveSidebarAttentionPinned(pinned);
  };
  const [newRoom, setNewRoom] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newFolderBotId, setNewFolderBotId] = useState<string | null>(null);
  const [newTaskFolderBotId, setNewTaskFolderBotId] = useState<string | null>(null);
  const newTaskFolderBot = state.bots.find((bot) => bot.id === newTaskFolderBotId);
  const [teamLibraryOpen, setTeamLibraryOpen] = useState(false);
  const [teamInstallUrl, setTeamInstallUrl] = useState<string | null>(null);
  const [archivedBotsOpen, setArchivedBotsOpen] = useState(false);
  const [teamFeedback, setTeamFeedback] = useState<{
    error: boolean;
    text: string;
    restoreBot?: { id: string; name: string };
    /** Just restored: what archiving switched off can go on again. */
    restored?: string[];
  } | null>(null);
  const [query, setQuery] = useState("");
  // Chosen in Settings → Appearance; the header's collapse button only flips
  // between the avatar rail and the last expanded density.
  const storedDensity = useSidebarDensity();
  const density = collapseToIcons ? "icons" : storedDensity;
  const defaultWidth = density === "compact" ? 272 : 320;
  const sidePanelOpen = state.computerOpen || state.inspectorOpen;
  const maxSidebarWidth = sidePanelOpen ? defaultWidth : Math.min(480, window.innerWidth - 320);
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(() => loadSidebarWidth());
  const widthRef = useRef(sidebarWidth);
  const [resizing, setResizing] = useState(false);
  const resizeTo = (width: number) => {
    const next = clampSidebarWidth(width, sidePanelOpen ? defaultWidth + 320 : window.innerWidth);
    if (next === Math.round(sidebarRef.current?.getBoundingClientRect().width ?? defaultWidth)) return null;
    widthRef.current = next;
    sidebarRef.current?.style.setProperty("--sidebar-width", `${next}px`);
    return next;
  };
  const finishResize = () => {
    setResizing(false);
    if (widthRef.current !== null) {
      setSidebarWidth(widthRef.current);
      saveSidebarWidth(widthRef.current);
    }
  };
  const [lastExpandedDensity, setLastExpandedDensity] = useState<Exclude<SidebarDensity, "icons">>(
    () => density === "icons" ? "comfortable" : density,
  );
  const pinnedCircles = usePinnedCircles();
  const universalPins = useUniversalPins();
  const [pinnedCircleThreadsCollapsed, setPinnedCircleThreadsCollapsed] = useState(true);
  // Compact is the quiet sidebar: a row is its name and its status, nothing
  // else (see the `quiet` prop on BotListItem and GroupListItem).
  const quietRows = density === "compact";
  const [collapsedSections, setCollapsedSections] = useState<string[]>(() => loadCollapsedSections());
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => loadSectionOrder());
  const [draggingSectionId, setDraggingSectionId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; place: SectionDropPlace } | null>(null);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const sectionDragRef = useRef<{
    from: string | null;
    over: { id: string; place: SectionDropPlace } | null;
  }>({ from: null, over: null });

  // The density can change here or from Settings, so react to the value
  // rather than to either control.
  useEffect(() => {
    if (density !== "icons") setLastExpandedDensity(density);
    // Search is hidden in avatar-only mode. Keeping its value would silently
    // filter bots, rooms, and message results with no visible way to clear it.
    else setQuery("");
  }, [density]);

  const toggleCollapsed = () => {
    setSidebarDensity(density === "icons" ? lastExpandedDensity : "icons");
  };
  // ⌘B folds the sidebar to its avatars and opens it again (SB6), on a
  // window wide enough to show it beside the chat; below that it is a
  // drawer with its own button.
  const toggleRef = useRef(toggleCollapsed);
  toggleRef.current = toggleCollapsed;
  useEffect(() => {
    if (collapseToIcons) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isSidebarToggle(event) || window.innerWidth < 768) return;
      event.preventDefault();
      toggleRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [collapseToIcons]);

  // Esc closes the drawer, mirroring ApiKeys.tsx:75-85. Bound only while the
  // drawer is open — on mobile, exactly when a bot/room context menu or the
  // New Room panel can be open on top of it, so the same Escape press closes
  // them together. Fine, since both directions are "get me out of here."
  useEffect(() => {
    if (!open || confirm || deletingRoom) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open, onClose, confirm, deletingRoom]);

  // Each header menu root wraps its trigger and its popover.
  const attentionMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  usePopoverDismiss(attentionOpen, attentionMenuRef, () => setAttentionOpen(false));
  usePopoverDismiss(plusOpen, plusMenuRef, () => setPlusOpen(false));

  useEffect(() => {
    if (remoteClient) return;
    return window.ogb?.onPackageInstall?.((url) => {
      setTeamInstallUrl(url);
      setTeamLibraryOpen(true);
    });
  }, [remoteClient]);

  useEffect(() => {
    if (!teamFeedback) return;
    const timer = window.setTimeout(() => setTeamFeedback(null), teamFeedback.restored || teamFeedback.restoreBot ? 15_000 : 5000);
    return () => window.clearTimeout(timer);
  }, [teamFeedback]);


  // Archive and delete share one pending confirmation at a time.
  const requestArchive = (bot: Bot) => {
    const current = currentArchivableBot(state.bots, bot.id);
    if (current) setConfirm({ kind: "archive", bot: current });
  };

  const archiveBot = async ({ id }: Pick<Bot, "id">) => {
    const bot = currentArchivableBot(state.bots, id);
    if (!bot) return;
    const activeBots = state.bots.filter((candidate) => !candidate.hidden);
    setTeamFeedback(null);
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: true }),
      });
      dispatch({ type: "botPatched", bot: response.bot });
      if (state.selectedId === bot.id) {
        const next = activeBots.find((candidate) => candidate.id !== bot.id);
        if (next) dispatch({ type: "select", id: next.id });
      }
      setTeamFeedback({
        error: false,
        text: response.switchedOff?.length ? t("sidebar.bot.archivedOff", { name: bot.name, names: shortNames(response.switchedOff) }) : t("sidebar.bot.archived", { name: bot.name }),
        restoreBot: { id: bot.id, name: bot.name },
      });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const undoBotArchive = async (bot: { id: string; name: string }) => {
    setTeamFeedback(null);
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      setTeamFeedback({ error: false, text: t("sidebar.archived.restored", { name: bot.name }), restored: [bot.id] });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const switchedOffByArchive = offByArchive(state, teamFeedback?.restored ?? []);
  const switchOnRestored = async () => {
    const restored = teamFeedback?.restored;
    setTeamFeedback(null);
    try {
      await switchOnAgain(switchedOffByArchive, dispatch);
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause), restored });
    }
  };

  const macInset = capabilities.windowChrome === "mac-inset";
  const browser = capabilities.host.label === "Browser";
  // macOS owns inset traffic lights; Windows hides the native bar and draws
  // caption buttons over the header's right end. Either way this top row is
  // the window's drag handle (ChatView/GroupView headers do the same).
  const draggableChrome = macInset || capabilities.windowChrome === "win-caption";
  // SAFETY: Electron's documented -webkit-app-region CSS property is not in
  // React's CSSProperties type, but the renderer accepts it as an inline style.
  const windowDragStyle = draggableChrome
    ? ({ WebkitAppRegion: "drag" } as React.CSSProperties)
    : undefined;
  // SAFETY: Same Electron-only CSS property as windowDragStyle; interactive
  // buttons must explicitly opt out of the draggable title-bar region.
  const windowNoDragStyle = draggableChrome
    ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
    : undefined;

  const q = query.trim().toLowerCase();

  // Message search rides the same box as the name filter: names match
  // instantly from local state; transcript hits are the SearchResults
  // section below the list (debounced, lands on the message).

  // UI-21: this mode's bots and rooms (SV-10 tags; untagged show in both).
  // The open conversation keeps its row after a switch, so the person is
  // never left in a chat the list cannot show.
  const inMode = (record: Bot | Group) => showsInMode(record, workMode) || record.id === state.selectedId;
  const matchingBots = state.bots
    .filter((b) => !b.hidden)
    .filter(inMode)
    .filter(
      (b) =>
        !q ||
        b.name.toLowerCase().includes(q) ||
        (b.title ?? "").toLowerCase().includes(q) ||
        preview(b, visibleMessages(b), state.instances).toLowerCase().includes(q) ||
        b.tasks?.some((task) => !task.routineRunId && task.title.toLowerCase().includes(q)) ||
        b.projects?.some((folder) => folder.name.toLowerCase().includes(q)),
    );
  const visibleGroups = state.groups.filter(inMode).filter((g) => !q || g.name.toLowerCase().includes(q) || g.tasks?.some((task) => task.title.toLowerCase().includes(q)));
  const {
    unsectionedChief,
    pinnedBots,
    sectionChiefs,
    sectionedBots,
    unsectionedBots,
  } = partitionSidebarBots(matchingBots, { universalPins });
  const { botChats, sectionedRooms, unsectionedRooms } = partitionSidebarGroups(visibleGroups);

  // User sections keep first-appearance order. The saved layout keeps an
  // empty section's former slot so it returns there when content comes back.
  const sectionNames: string[] = (state.sections ?? []).filter((name) => !q || name.toLowerCase().includes(q.toLowerCase()));
  for (const bot of sectionedBots) {
    if (!sectionNames.includes(bot.section!)) sectionNames.push(bot.section!);
  }
  for (const bot of sectionChiefs) {
    if (!sectionNames.includes(bot.section!)) sectionNames.push(bot.section!);
  }
  for (const group of sectionedRooms) {
    if (!sectionNames.includes(group.section!)) sectionNames.push(group.section!);
  }
  const naturalSectionIds = [
    ...(pinnedBots.length > 0 && !universalPins ? [PINNED_SECTION_ID] : []),
    ...(unsectionedRooms.length > 0 ? [CHANNELS_SECTION_ID] : []),
    ...(botChats.length > 0 ? [BOT_CHATS_SECTION_ID] : []),
    ...(unsectionedBots.length > 0 ? [BOTS_SECTION_ID] : []),
    ...sectionNames.map(userSectionId),
  ];
  const sectionIds = orderedSidebarSections(naturalSectionIds, sectionOrder);
  // Circle mode removes these bots from the normal rows. Their thread list
  // stays at the bottom and is not part of the draggable section order.
  const showPinnedCircleThreads = pinnedCircleThreadListVisible(pinnedCircles, density, pinnedBots.length);
  const layoutInteractive = sidebarLayoutInteractive(density, q);
  const sectionCollapsed = (id: string) =>
    sidebarSectionCollapsed(id, collapsedSections, density, q);

  const toggleSection = (id: string) => {
    if (!layoutInteractive) return;
    const next = toggleCollapsedSection(collapsedSections, id);
    setCollapsedSections(next);
    saveCollapsedSections(next);
  };

  const commitSectionOrder = (visibleOrder: string[]) => {
    if (!layoutInteractive) return;
    const next = mergeSectionOrder(sectionOrder, visibleOrder);
    if (sameSectionOrder(next, sectionOrder)) return;
    setSectionOrder(next);
    saveSectionOrder(next);
  };

  const announceSectionPosition = (id: string, visibleOrder: string[]) => {
    const position = visibleOrder.indexOf(id);
    if (position < 0) return;
    setReorderAnnouncement(
      t("sidebar.section.moved", {
        name: sectionLabel(id),
        position: position + 1,
        count: visibleOrder.length,
      }),
    );
  };

  const moveSidebarSection = (id: string, direction: -1 | 1) => {
    const next = moveSection(sectionIds, id, direction);
    if (sameSectionOrder(next, sectionIds)) return;
    commitSectionOrder(next);
    announceSectionPosition(id, next);
  };

  const resetSectionDrag = () => {
    sectionDragRef.current = { from: null, over: null };
    setDraggingSectionId(null);
    setDropTarget(null);
  };

  const updateSectionDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (!layoutInteractive || !sectionDragRef.current.from) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const place: SectionDropPlace = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const next = { id, place };
    sectionDragRef.current.over = next;
    setDropTarget(next);
  };

  const dropSection = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) return;
    event.preventDefault();
    const from =
      event.dataTransfer.getData("application/x-openmausbot-sidebar-section") ||
      event.dataTransfer.getData("text/plain") ||
      sectionDragRef.current.from;
    const over = sectionDragRef.current.over;
    if (from && over) {
      const next = placeSection(sectionIds, from, over.id, over.place);
      if (!sameSectionOrder(next, sectionIds)) {
        commitSectionOrder(next);
        announceSectionPosition(from, next);
      }
    }
    resetSectionDrag();
  };
  const archivedBots = state.bots.filter((bot) => bot.hidden);
  // Every thread across every bot that needs the person right now — the
  // same rule and order as the sidebar tree, so the bell can never
  // disagree with it.
  const attention = crossBotAttentionThreads(state.bots, state.pendingQueued, undefined, state.groups);
  // Every pinned thread across every bot and room — the thread-level twin
  // of the built-in pinned-bots section, which only ever covered whole bots.
  const pinnedThreads = crossBotPinnedThreads(state.bots, state.groups, state.pendingQueued);
  const pendingBotUndo = teamFeedback?.restoreBot;
  const botRow = (bot: Bot) => botRowProps(state, dispatch, bot, { density, quiet: quietRows, query: q, onMenu: setMenu });
  return {
    state, dispatch, now, cloudOwner, endHowTo, showThreads, remoteClient, importReturnRef, sidebarRef,
    confirm, setConfirm, cancelConfirm, menu, setMenu, sectionPicker, setSectionPicker, newTeam, setNewTeam,
    setTeamMenu, teamMotion, teamMenuReturn, closeTeamMenu, renamedTeam, deletingTeam, setDeletingTeam,
    teamDeletePending, setTeamDeletePending, teamDeleteRunning, moveToTeam, setMoveToTeam, renameTeam,
    setRenameTeam, shareTeam, setShareTeam, roomMenu, setRoomMenu, roomSectionPicker, setRoomSectionPicker,
    setDeletingRoomId, deletingRoom, setPlusOpen, plusMotion, advanced, setAttentionOpen, attentionMotion,
    attentionPinned, setAttentionPinned, newRoom, setNewRoom, newChatOpen, setNewChatOpen, newFolderBotId,
    setNewFolderBotId, setNewTaskFolderBotId, newTaskFolderBot, teamLibraryOpen, setTeamLibraryOpen,
    teamInstallUrl, setTeamInstallUrl, archivedBotsOpen, setArchivedBotsOpen, teamFeedback, setTeamFeedback,
    query, setQuery, density, defaultWidth, sidePanelOpen, maxSidebarWidth, sidebarWidth, setSidebarWidth,
    widthRef, resizing, setResizing, resizeTo, finishResize, pinnedCircles, universalPins,
    pinnedCircleThreadsCollapsed, setPinnedCircleThreadsCollapsed, quietRows, draggingSectionId,
    setDraggingSectionId, dropTarget, reorderAnnouncement, sectionDragRef, toggleCollapsed, attentionMenuRef,
    plusMenuRef, requestArchive, archiveBot, undoBotArchive, macInset, browser, windowDragStyle,
    windowNoDragStyle, q, matchingBots, visibleGroups, botChats, sectionedRooms, unsectionedRooms, sectionIds,
    showPinnedCircleThreads, layoutInteractive, sectionCollapsed, toggleSection, moveSidebarSection,
    resetSectionDrag, updateSectionDropTarget, dropSection, archivedBots, attention, pinnedThreads,
    pendingBotUndo, switchedOffByArchive, switchOnRestored, botRow, unsectionedChief, pinnedBots, sectionChiefs, sectionedBots, unsectionedBots,
    collapseToIcons,
  };
}

export type SidebarController = ReturnType<typeof useSidebarController>;
