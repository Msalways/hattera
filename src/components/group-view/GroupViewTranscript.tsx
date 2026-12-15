import { activeLocale, t } from "@/lib/i18n";
import { BotAvatar } from "../Avatar";
import { TurnPresence } from "../TurnPresence";
import { groupResponseHint, jevRoomRoutingOn } from "@/lib/group-routing";
import { CitationSelectionToolbar } from "../CitationUI";
import { Composer } from "../Composer";
import { GroupExecution } from "../GroupExecution";
import { appendDraftAttachments } from "@/lib/drafts";
import { RoomSetup } from "./RoomSetup";
import { Transcript } from "./Transcript";
import type { GroupViewController } from "./useGroupViewController";

export function renderGroupViewTranscript(s: GroupViewController) {
  const {
    state, composerDock, selectReply, members, speaker, setupPending, toolInFlight, activity, awaited,
    popping, presenceVisible, presenceSpeaker, unreadDivider, scrollRef, transcriptRef, topSentinelRef,
    windowedMessages, hiddenCount, laterCount, olderPending, showLater, scrollHandlers, group,
  } = s;
  return (
    <div
      ref={scrollRef}
      className="glass-scroller h-full overflow-x-hidden overflow-y-auto px-5 [overflow-anchor:none]"
      // Rows scrolled into view (keyboard focus, the edit box) stop above
      // the docked message box, not under it: the same room the rows get.
      style={{ scrollPaddingBottom: composerDock.pad }}
      {...scrollHandlers}
    >
      {setupPending ? (
        <div className="flex min-h-full w-full items-center pb-8" style={{ paddingTop: "calc(var(--glass-top, 0px) + 2rem)" }}>
          <RoomSetup group={group} members={members} />
        </div>
      ) : (
      <div
        ref={transcriptRef}
        className="glass-scroller-content mx-auto flex w-full max-w-chat flex-col gap-3"
        style={{ paddingBottom: composerDock.pad }}
        role="log"
        // off, as in ChatView: TranscriptAnnouncer speaks once per reply
        aria-live="off"
        aria-label={t("room.aria", { name: group.name })}
      >
        {group.messages.length === 0 && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
            <div className="flex -space-x-2">
              {members.slice(0, 3).map((b) => (
                <BotAvatar
                  key={b.id}
                  bot={b}
                  state="happy"
                  size={44}
                  motion="none"
                  motionKey={0}
                  animated={false}
                />
              ))}
            </div>
            <div className="text-[17px] font-semibold text-ink">{group.name}</div>
            <div className="max-w-[380px] text-[14px] text-ink-secondary">
              {groupResponseHint(group, members, { jevOn: jevRoomRoutingOn(state.config) })}
            </div>
          </div>
        )}
        {/* Reverse infinite scroll sentinel and smooth loading indicator */}
        {olderPending ? (
          <div className="flex items-center justify-center gap-2 py-3 text-xs text-ink-secondary">
            <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            <span>{t("chat.loadingEarlier")}</span>
          </div>
        ) : hiddenCount > 0 || group.hasMore ? (
          <div ref={topSentinelRef} className="h-2 w-full pointer-events-none" aria-hidden="true" />
        ) : null}
        <Transcript
          group={group}
          members={members}
          locale={activeLocale()}
          messages={windowedMessages}
          transcript={group.messages}
          emergingId={popping?.id}
          unreadDividerId={unreadDivider.messageId}
          unreadDividerFading={unreadDivider.fading}
          onReply={selectReply}
        />
        {laterCount > 0 && (
          <div className="flex justify-center">
            <button
              onClick={showLater}
              className="rounded-full border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink"
            >
              {t("chat.showLater", { count: laterCount })}
            </button>
          </div>
        )}
        {(speaker || presenceVisible) && (
          <TurnPresence
            avatar={
              // the speaker's real profile image when it has one, as in ChatView
              <BotAvatar
                bot={presenceSpeaker ?? { color: "green" }}
                state={toolInFlight && !awaited ? "working" : "thinking"}
                size={36}
                forward={false}
                lookAround={1}
                trackPointer={false}
              />
            }
            visible={presenceVisible}
            phrases={activity.phrases}
            phase={activity.phase}
            seed={`${group.id}:${group.turnStartedAt ?? ""}:${speaker?.id ?? ""}`}
            answering={popping !== null}
            since={speaker ? group.turnStartedAt ?? null : null}
          />
        )}
      </div>
      )}
    </div>
  );
}

export function renderGroupViewDock(s: GroupViewController) {
  const {
    composerDockRef, remoteExecutionComposer, setRemoteExecutionComposer, replyTo, clearReply, consumeReply,
    restoreReply, members, setupPending, scrollRef, group,
  } = s;
  return (
    <div ref={composerDockRef} className="absolute inset-x-0 bottom-0 z-[2]">
    {/* The transcript's reading column (M15), as in a bot's chat. */}
    <div className="mx-auto w-full max-w-[calc(var(--container-chat)+2.5rem)]">
    {group.sharedGroupId && <GroupExecution key={group.id} group={group} onRemote={setRemoteExecutionComposer} />}
    {!remoteExecutionComposer && <Composer
      key={group.threadId}
      group={group}
      members={members}
      locked={setupPending}
      replyTo={replyTo}
      onClearReply={clearReply}
      onConsumeReply={consumeReply}
      onRestoreReply={restoreReply}
    />}
    <CitationSelectionToolbar
      key={`${group.id}:${group.threadId}`}
      viewportRef={scrollRef}
      onAdd={(citation) => appendDraftAttachments(`group:${citation.source.ownerId}:${citation.source.threadId}`, [citation])}
    />
    </div>
    </div>
  );
}
