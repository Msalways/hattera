import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { ChevronDown, MoreHorizontal, Pin, Plus, Search, Settings2, X } from "lucide-react";
import { defaultResponderName, effectiveDefaultResponder, jevRoomRoutingOn } from "@/lib/group-routing";
import type { Bot, Group } from "@/state/store";
import { ChatErrorBanner, ChatNotice } from "../ChatErrorBanner";
import { ChatFindBar } from "../ChatFindBar";
import { GroupTaskPicker } from "../TaskPicker";
import { GroupUsageChip } from "../GroupUsageChip";
import { roomThreadFields, TaskCardPanel } from "../TaskCardPanel";
import { cn } from "@/lib/cn";
import { citationPreviewText } from "@/lib/citations";
import { RoomSetupSheet } from "./RoomSetup";
import { RightNowStrip } from "./RightNowStrip";
import { taskDoneMet } from "@/lib/room-activity";
import type { GroupViewController } from "./useGroupViewController";
import { PhoneNeedsYouButton } from "../needs-you/PhoneNeedsYouButton";

const CHIP = "flex h-8 shrink-0 items-center gap-1 rounded-full border border-hairline/40 bg-raised/60 px-2.5 text-[12.5px] font-medium text-ink hover:bg-raised";

/** Who answers a plain message, as the header's lead chip says it. */
function responderLabel(group: Group, members: Bot[], jevOn: boolean): string {
  const responder = effectiveDefaultResponder(group, members);
  if (responder.kind === "everyone") return t("room.responder.everyoneOption");
  if (responder.kind === "mentions") return t("room.responder.mentionsOption");
  if (responder.kind === "auto") return jevOn ? t("room.responder.autoOption") : t("room.responder.autoOptionOff");
  const lead = members.find((member) => member.id === responder.botId);
  return t("room.responder.leadOption", { name: lead?.name ?? t("room.responder.leadFallback") });
}

/** More: search and room setup, in a small menu beside the members. */
function RoomMoreMenu({ onSearch, onSetup }: { onSearch: () => void; onSetup: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target instanceof Node ? event.target : null)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  const item = "flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-ink hover:bg-raised/50";
  const pick = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        data-roomhead-control="more"
        onClick={() => setOpen((value) => !value)}
        aria-label={t("room.header.more")}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("room.header.more")}
        className={cn("rounded-md p-1.5 hover:bg-raised", open ? "text-accent" : "text-ink-secondary hover:text-ink")}
      >
        <MoreHorizontal size={18} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-40 mt-1 w-[200px] overflow-hidden rounded-xl border border-hairline/50 bg-card py-1 shadow-2xl shadow-black/50">
          <button type="button" role="menuitem" className={item} onClick={pick(onSearch)} title={t("chat.findShortcut")}>
            <Search size={14} className="text-ink-secondary" aria-hidden="true" /> {t("room.header.search")}
          </button>
          <button type="button" role="menuitem" className={item} onClick={pick(onSetup)}>
            <Settings2 size={14} className="text-ink-secondary" aria-hidden="true" /> {t("room.header.setup")}
          </button>
        </div>
      )}
    </div>
  );
}

/** QW-3: one row of five controls (room name, threads, lead, members,
 * more). The rest of what a room offers is in room setup. The cost chip's
 * place is held from the start, so its first appearance moves nothing. */
export function GroupViewHeader({ s }: { s: GroupViewController }) {
  const {
    state, remoteClient, headerDragProps, headerNoDragStyle, controlsShiftStyle,
    setMembersOpen, setFindOpen, membersTriggerRef, members, setupPending, memberMauses, group,
  } = s;
  const [setupOpen, setSetupOpen] = useState(false);
  useEffect(() => setSetupOpen(false), [group.id]);
  const openSetup = () => setSetupOpen(true);
  return (
    <div
      {...headerDragProps}
      className={cn(
        // @container so the row can drop its quieter parts in a narrow column.
        "@container/roomhead px-5 py-3",
        // Room for the drawer button, which overlays this corner below md.
        "pl-12 md:pl-5",
      )}
    >
      <div data-roomhead-row className="flex items-center gap-2">
        <div data-roomhead-identity className="flex min-w-0 flex-1 items-center gap-1.5" style={headerNoDragStyle}>
          <button
            type="button"
            data-roomhead-control="name"
            onClick={openSetup}
            aria-label={t("room.header.setupAria", { name: group.name })}
            title={t("room.header.setupAria", { name: group.name })}
            className="flex min-w-[4.5rem] shrink items-center gap-1 rounded-md px-1 py-0.5 hover:bg-raised"
          >
            <span className="truncate text-[15px] font-semibold text-ink">{group.name}</span>
            <ChevronDown size={13} className="shrink-0 text-ink-secondary" aria-hidden="true" />
          </button>
          {!setupPending && !group.dm && <GroupTaskPicker group={group} />}
        </div>
        <div
          data-roomhead-controls
          className="flex shrink-0 items-center gap-1.5"
          // The caption buttons sit over the header's right end; drop this
          // control row 16px (visual only) below the 26px overlay.
          style={controlsShiftStyle}
        >
          <span data-testid="group-usage-slot" className="inline-flex min-w-[3.5rem] justify-end @max-xl/roomhead:hidden">
            <GroupUsageChip usage={group.usage} />
          </span>
          {!remoteClient && !setupPending && !group.dm && (
            <button
              type="button"
              data-roomhead-control="lead"
              onClick={openSetup}
              title={t("room.setup.whoAnswers")}
              className={cn(CHIP, "max-w-[160px] @max-xl/roomhead:hidden")}
            >
              <span className="truncate">{responderLabel(group, members, jevRoomRoutingOn(state.config))}</span>
            </button>
          )}
          {group.dm || remoteClient ? (
            <span data-roomhead-control="members" className="flex items-center -space-x-1.5">{memberMauses}</span>
          ) : (
            // The roster lives where you already look to see who is in the
            // room; a dashed + says the row is editable without shouting.
            <button
              ref={membersTriggerRef}
              type="button"
              data-roomhead-control="members"
              onClick={() => setMembersOpen(true)}
              title={t("room.members.manage")}
              aria-label={
                members.length === 1
                  ? t("room.members.ariaOne")
                  : t("room.members.ariaMany", { count: members.length })
              }
              className="flex items-center gap-1.5 rounded-full py-0.5 pl-1 pr-1.5 hover:bg-raised/60"
            >
              <span className="flex items-center -space-x-1.5">{memberMauses}</span>
              <span className="flex size-[18px] items-center justify-center rounded-full border border-dashed border-hairline/70 text-ink-secondary @max-xl/roomhead:hidden">
                <Plus size={11} />
              </span>
            </button>
          )}
          {/* A phone's one-row header ends with what waits for the owner (UI-61). */}
          <PhoneNeedsYouButton />
          <RoomMoreMenu onSearch={() => setFindOpen(true)} onSetup={openSetup} />
        </div>
      </div>
      {setupOpen && (
        <RoomSetupSheet
          group={group}
          members={members}
          remoteClient={remoteClient}
          onClose={() => setSetupOpen(false)}
          onOpenMembers={() => setMembersOpen(true)}
          onOpenFind={() => setFindOpen(true)}
        />
      )}
    </div>
  );
}

export function renderGroupViewBanners(s: GroupViewController) {
  const {
    state, dispatch, remoteClient, bulletinOpen, setBulletinOpen, bulletinDraft, setBulletinDraft,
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

      {/* UI-31: one line per member at work, from their live presence. */}
      {!setupPending && !group.dm && <RightNowStrip members={members} />}

      {/* 1b-01: the shown thread's kind and card, while task threads are on. */}
      {!remoteClient && !setupPending && !group.dm && (() => {
        const fields = roomThreadFields(group.tasks?.find((task) => task.threadId === group.threadId));
        if (!fields || (fields.kind === "overview" && fields.status === "open")) return null;
        return <TaskCardPanel key={group.threadId} groupId={group.id} threadId={group.threadId} fields={fields} doneMet={taskDoneMet(group.messages)} />;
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
