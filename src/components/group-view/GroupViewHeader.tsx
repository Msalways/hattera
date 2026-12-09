import { t } from "@/lib/i18n";
import { Pin, Plus, Search, X } from "lucide-react";
import { routingSpineRunning } from "@/lib/feature-flags";
import { defaultResponderName, jevRoomRoutingOn } from "@/lib/group-routing";
import { ChatErrorBanner, ChatNotice } from "../ChatErrorBanner";
import { ChatFindBar } from "../ChatFindBar";
import { ConversationTurnLimit } from "../ConversationTurnLimit";
import { GroupTaskPicker } from "../TaskPicker";
import { GroupUsageChip } from "../GroupUsageChip";
import { RoomModelOverrides } from "../RoomModelOverrides";
import { roomThreadFields, TaskCardPanel } from "../TaskCardPanel";
import { GroupSharing } from "../GroupSharing";
import { ExportTranscriptMenu } from "../ExportTranscriptMenu";
import { GroupCallButton } from "../GroupCallView";
import { cn } from "@/lib/cn";
import { citationPreviewText } from "@/lib/citations";
import { DefaultResponderSelect } from "./RoomLines";
import { RoomWorkingFolder, RoomWorkingFolderChip } from "./RoomWorkingFolder";
import type { GroupViewController } from "./useGroupViewController";

export function renderGroupViewHeader(s: GroupViewController) {
  const {
    state, remoteClient, headerDragProps, headerNoDragStyle, controlsShiftStyle, setFolderOpen,
    setMembersOpen, findOpen, setFindOpen, membersTriggerRef, members, setupPending, memberMauses, group,
  } = s;
  return (
    <div
      {...headerDragProps}
      className={cn(
        // @container so the header can wrap in a narrow column. A container
        // query never matches the container itself, so the row that has to
        // wrap is the child below, not this element.
        "@container/roomhead px-5 py-3",
        // Room for the drawer button, which overlays this corner below md.
        "pl-11 md:pl-5",
      )}
    >
      {/* The control row cannot shrink below its content, so in a narrow
          column (a phone, or the sidebar open in a small window) the room
          name truncated to nothing and the thread picker slid under the
          controls. Narrow, the header wraps like the 1:1 chat header: name
          line on top, controls underneath on the right. The room's controls
          do not fold to icons, so it wraps below 48rem rather than 30rem. */}
      <div data-roomhead-row className="flex items-center justify-between @max-3xl/roomhead:flex-wrap @max-3xl/roomhead:gap-y-1">
      <div data-roomhead-identity className="flex min-w-0 items-center gap-2 @max-3xl/roomhead:basis-full" style={headerNoDragStyle}>
        <span className="truncate text-[15px] font-semibold text-ink">{group.name}</span>
        {!setupPending && !group.dm && <GroupTaskPicker group={group} />}
      </div>
      <div
        data-roomhead-controls
        className="flex items-center gap-1.5 @max-3xl/roomhead:ml-auto @max-3xl/roomhead:flex-wrap @max-3xl/roomhead:justify-end"
        // The caption buttons sit over the header's right end; drop this
        // control row 16px (visual only) below the 26px overlay.
        style={controlsShiftStyle}
      >
        <button
          type="button"
          onClick={() => setFindOpen((open) => !open)}
          aria-label={t("chat.find")}
          aria-pressed={findOpen}
          className={cn(
            "rounded-md p-1.5 hover:bg-raised",
            findOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
          )}
          title={t("chat.findShortcut")}
        >
          <Search size={18} />
        </button>
        <ExportTranscriptMenu
          title={group.name}
          messages={group.messages}
          isGroup
        />
        {!setupPending && <ConversationTurnLimit group={group} />}
        <GroupCallButton group={group} members={members} />
        <GroupUsageChip usage={group.usage} />
        {!remoteClient && !group.dm && <GroupSharing group={group} />}
        {!remoteClient && !setupPending && !group.dm && <RoomWorkingFolderChip group={group} onToggle={() => setFolderOpen((open) => !open)} />}
        {!remoteClient && !setupPending && !group.dm && <DefaultResponderSelect group={group} members={members} />}
        {/* P1-21: the owner's model per bot for this thread, while the routing spine runs. */}
        {!remoteClient && !setupPending && routingSpineRunning(state.config) && <RoomModelOverrides key={group.threadId} threadId={group.threadId} members={members} />}
        {group.dm || remoteClient ? (
          memberMauses
        ) : (
          // The roster lives where you already look to see who is in the
          // room; a dashed + says the row is editable without shouting.
          <button
            ref={membersTriggerRef}
            type="button"
            onClick={() => setMembersOpen(true)}
            title={t("room.members.manage")}
            aria-label={
              members.length === 1
                ? t("room.members.ariaOne")
                : t("room.members.ariaMany", { count: members.length })
            }
            className="flex items-center gap-1.5 rounded-full py-0.5 pl-1 pr-1.5 hover:bg-raised/60"
          >
            {memberMauses}
            <span className="flex size-[18px] items-center justify-center rounded-full border border-dashed border-hairline/70 text-ink-secondary">
              <Plus size={11} />
            </span>
          </button>
        )}
      </div>
      </div>
    </div>
  );
}

export function renderGroupViewBanners(s: GroupViewController) {
  const {
    state, dispatch, remoteClient, bulletinOpen, setBulletinOpen, bulletinDraft, setBulletinDraft, folderOpen,
    findOpen, setFindOpen, members, setupPending, saveBulletin, group,
  } = s;
  return (
    <>
      {findOpen && <ChatFindBar threadId={group.threadId} onClose={() => setFindOpen(false)} />}
      <ChatErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })} />
      <ChatNotice notice={state.notice} />

      {/* An Auto room answers like lead mode while the decision model is off: say so, once. */}
      {!setupPending && !group.dm && !remoteClient && state.config && group.defaultResponder.kind === "auto" && !jevRoomRoutingOn(state.config) && (
        <div className="w-full px-5">
          <p data-testid="room-jev-off" className="mb-1 px-2 text-[12px] text-ink-secondary">
            {t("room.responder.jevOffHint", { name: defaultResponderName(group, members) ?? t("room.responder.leadFallback") })}{" "}
            <button
              type="button"
              onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "decisionModel" })}
              className="cursor-pointer text-accent hover:underline"
            >
              {t("room.responder.jevOffOpen")}
            </button>
          </p>
        </div>
      )}

      {/* Bulletin: one pinned line; click to edit */}
      {!setupPending && <div className="w-full px-5">
        {bulletinOpen ? (
          <div className="mb-1 rounded-lg border border-hairline/40 bg-panel p-2">
            <textarea
              autoFocus
              dir="auto"
              value={bulletinDraft}
              onChange={(e) => setBulletinDraft(e.target.value)}
              onBlur={saveBulletin}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveBulletin();
                if (e.key === "Escape") {
                  setBulletinDraft(group.bulletin);
                  setBulletinOpen(false);
                }
              }}
              placeholder={t("room.bulletin.placeholder")}
              rows={4}
              className="w-full resize-none bg-transparent text-[13px] leading-relaxed text-ink placeholder:text-ink-secondary focus:outline-none"
            />
          </div>
        ) : (
          <button
            disabled={remoteClient}
            onClick={() => { if (!remoteClient) setBulletinOpen(true); }}
            className={cn("mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left", !remoteClient && "hover:bg-raised/40")}
            title={t("room.bulletin.title")}
          >
            <Pin size={12} className="shrink-0 text-ink-secondary" />
            <span dir="auto" className={cn("truncate text-[12.5px]", group.bulletin ? "text-ink-secondary" : "text-ink-tertiary")}>
              {group.bulletin.split("\n")[0] || (remoteClient ? t("room.bulletin.none") : t("room.bulletin.add"))}
            </span>
          </button>
        )}
      </div>}

      {/* Working folder card — the chip in the header toggles it */}
      {!setupPending && folderOpen && !group.dm && (
        <div className="w-full px-5">
          <div className="mb-1">
            <RoomWorkingFolder group={group} />
          </div>
        </div>
      )}

      {/* 1b-01: the shown thread's kind and card, while task threads are on. */}
      {!remoteClient && !setupPending && !group.dm && (() => {
        const fields = roomThreadFields(group.tasks?.find((task) => task.threadId === group.threadId));
        if (!fields || (fields.kind === "overview" && fields.status === "open")) return null;
        return <TaskCardPanel key={group.threadId} groupId={group.id} threadId={group.threadId} fields={fields} />;
      })()}

      {/* Pinned message banner — resolves against the room's full transcript */}
      {(() => {
        const pinned = group.messages.find((m) => m.id === group.pinnedMessageId && m.kind === "text");
        const text = pinned ? citationPreviewText(pinned.text ?? "").replace(/\s+/g, " ").trim() : "";
        if (!pinned || !text) return null;
        const sender = pinned.role === "user" ? t("chat.you") : (pinned.from?.name ?? t("room.aBot"));
        return (
          <div className="w-full px-5">
            <div className="mb-2 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/[0.07] px-3 py-1.5">
              <Pin size={12} className="shrink-0 text-accent" />
              <button
                onClick={() => dispatch({ type: "focusMessage", threadId: group.threadId, messageId: pinned.id })}
                className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                title={t("chat.pinnedJump")}
              >
                <span className="shrink-0 text-[11.5px] font-medium text-accent">{sender}</span>
                <span dir="auto" className="truncate text-[12.5px] text-ink-secondary">{text}</span>
              </button>
              <button
                onClick={() => dispatch({ type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: "" } })}
                aria-label={t("chat.unpinMessage")}
                title={t("chat.unpin")}
                className={cn("shrink-0 rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink", remoteClient && "hidden")}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        );
      })()}
    </>
  );
}
