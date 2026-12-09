import { Plus } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { MIN_QUERY, SearchResults } from "../SearchResults";
import { BOT_CHATS_SECTION_ID, BOTS_SECTION_ID, CHANNELS_SECTION_ID, PINNED_SECTION_ID, userSectionName } from "@/lib/sidebar-layout";
import { sidebarSectionAttention } from "@/lib/sidebar-attention";
import { GlassScroller } from "../GlassScrollFrame";
import { SidebarSectionHeader } from "../SidebarSectionHeader";
import { sidebarBotActivityTasks } from "../SidebarBotActivity";
import { BotListItem } from "./BotListItem";
import { GroupListItem } from "./GroupRows";
import { PinnedBotRoster, PinnedCircleThreadSection } from "./PinnedBots";
import { sectionLabel } from "./shared";
import type { SidebarController } from "./useSidebarController";

export function renderSidebarSections(s: SidebarController) {
  const {
    state, remoteClient, setTeamMenu, teamMenuReturn, setDeletingTeam, setMoveToTeam, setRoomMenu, query,
    setQuery, density, pinnedCircles, pinnedCircleThreadsCollapsed, setPinnedCircleThreadsCollapsed,
    quietRows, draggingSectionId, setDraggingSectionId, dropTarget, sectionDragRef, q, matchingBots,
    visibleGroups, botChats, sectionedRooms, unsectionedRooms, sectionIds, showPinnedCircleThreads,
    layoutInteractive, sectionCollapsed, toggleSection, moveSidebarSection, resetSectionDrag,
    updateSectionDropTarget, dropSection, botRow, unsectionedChief, pinnedBots, sectionChiefs,
    sectionedBots, unsectionedBots,
  } = s;
  return (
    <GlassScroller className="px-2">
      <div className="flex flex-col gap-0.5">
        {matchingBots.length === 0 && visibleGroups.length === 0 && q && q.length < MIN_QUERY && (
          <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">{t("sidebar.noMatch", { query })}</div>
        )}
        {unsectionedChief && (
          <div className="mb-1.5">
            <BotListItem {...botRow(unsectionedChief)} />
          </div>
        )}
        {sectionIds.map((id, index) => {
          const sectionName = userSectionName(id);
          const sectionChiefItems = sectionName
            ? sectionChiefs.filter((bot) => bot.section === sectionName)
            : [];
          const sectionGroupItems =
            id === CHANNELS_SECTION_ID
              ? unsectionedRooms
              : id === BOT_CHATS_SECTION_ID
                ? botChats
                : sectionName
                  ? sectionedRooms.filter((group) => group.section === sectionName)
                  : [];
          const sectionBotItems =
            id === PINNED_SECTION_ID
              ? pinnedBots
              : id === BOTS_SECTION_ID
                ? unsectionedBots
                : sectionName
                  ? sectionedBots.filter((bot) => bot.section === sectionName)
                  : [];
          const collapsed = sectionCollapsed(id);
          const queued = collapsed ? [...sectionChiefItems, ...sectionBotItems].flatMap((bot) =>
            sidebarBotActivityTasks(bot, state.pendingQueued).filter((task) => task.queued).map((task) => `${bot.name}: ${task.title}`)) : [];
          const attention = collapsed
            ? sidebarSectionAttention(
                [...sectionChiefItems, ...sectionBotItems],
                sectionGroupItems,
              )
            : undefined;
          return (
            <div
              key={id}
              data-sidebar-section-id={id}
              onDragOver={(event) => updateSectionDropTarget(event, id)}
              onDrop={dropSection}
              className={cn(
                "flex flex-col gap-0.5",
                density !== "icons" && index > 0 && "pt-3",
              )}
            >
              {dropTarget?.id === id && dropTarget.place === "before" && draggingSectionId !== id && (
                <div className="mx-2 h-0.5 rounded-full bg-accent" />
              )}
              {density !== "icons" && (
                <SidebarSectionHeader
                  name={sectionLabel(id)}
                  onContextMenu={!remoteClient && layoutInteractive && sectionName ? (event) => {
                    event.preventDefault();
                    teamMenuReturn.current = event.currentTarget.querySelector<HTMLElement>("button") ?? event.currentTarget;
                    setTeamMenu({ name: sectionName, x: Math.max(8, Math.min(event.clientX, window.innerWidth - 230)), y: Math.max(8, Math.min(event.clientY, window.innerHeight - 150)) });
                  } : undefined}
                  collapsed={collapsed}
                  attention={attention}
                  onToggle={layoutInteractive ? () => toggleSection(id) : undefined}
                  reorderable={layoutInteractive && sectionIds.length > 1}
                  dragging={draggingSectionId === id}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("application/x-openmausbot-sidebar-section", id);
                    event.dataTransfer.setData("text/plain", id);
                    sectionDragRef.current = { from: id, over: null };
                    setDraggingSectionId(id);
                  }}
                  onDragEnd={resetSectionDrag}
                  onMove={(direction) => moveSidebarSection(id, direction)}
                  onDelete={!remoteClient && sectionName ? () => setDeletingTeam(sectionName) : undefined}
                />
              )}
              {collapsed && queued.length > 0 && <button type="button" onClick={() => toggleSection(id)}
                title={`${t("task.queued")} · ${queued.join(", ")}`} aria-label={`${t("sidebar.section.expand", { name: sectionLabel(id) })} · ${t("task.queued")} · ${queued.join(", ")}`}
                className="mx-3 mb-1 inline-flex h-7 items-center self-start rounded-full bg-raised/50 px-3 text-[13px] font-medium leading-4 text-ink-secondary hover:text-ink">{t("task.queued")} · {queued.length}</button>}
              {!collapsed && (
                <>
                  {sectionChiefItems.map((bot) => <BotListItem key={bot.id} {...botRow(bot)} />)}
                  {sectionGroupItems.map((group) => (
                    <GroupListItem
                      key={group.id}
                      group={group}
                      density={density}
                      quiet={quietRows}
                      query={q}
                      onMenu={setRoomMenu}
                    />
                  ))}
                  {id === PINNED_SECTION_ID ? (
                    <PinnedBotRoster
                      bots={sectionBotItems}
                      density={density}
                      circles={pinnedCircles}
                      row={botRow}
                    />
                  ) : sectionBotItems.map((bot) => <BotListItem key={bot.id} {...botRow(bot)} />)}
                  {!remoteClient && sectionName && layoutInteractive && (
                    <button onClick={() => setMoveToTeam(sectionName)} aria-label={t(state.bots.some(bot => !bot.hidden && bot.section?.trim() === sectionName) ? "team.manageBotsIn" : "team.addBotsTo", { name: sectionName })}
                      className="mx-3 my-1 flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink">
                      <Plus size={13} /> {t(state.bots.some(bot => !bot.hidden && bot.section?.trim() === sectionName) ? "team.manageBots" : "team.addBots")}
                    </button>
                  )}
                </>
              )}
              {dropTarget?.id === id && dropTarget.place === "after" && draggingSectionId !== id && (
                <div className="mx-2 h-0.5 rounded-full bg-accent" />
              )}
            </div>
          );
        })}
        <SearchResults query={query} onLanded={() => setQuery("")} />
        {showPinnedCircleThreads && (
          <PinnedCircleThreadSection
            bots={pinnedBots}
            collapsed={pinnedCircleThreadsCollapsed}
            onToggle={() => setPinnedCircleThreadsCollapsed((collapsed) => !collapsed)}
            row={botRow}
          />
        )}
      </div>
    </GlassScroller>
  );
}
