import { Fragment, useCallback } from "react";
import { WorkingDots } from "@/components/WorkingIndicator";
import { TurnPresence } from "../TurnPresence";
import { LiveTurn } from "../LiveTurn";
import { t } from "@/lib/i18n";
import { ThoughtSlot } from "../ThoughtBlock";
import { localDay } from "@/lib/transcript-derivations";
import { MessagesList } from "./MessagesList";
import { EmptyChat } from "./TranscriptRows";
import { useFirstTasksDone } from "./FirstTasks";
import { ChatRowsContext } from "./rows";
import { OpenChangedFileProvider, OpenSavedFileProvider, ToolEventsProvider } from "../ToolEvents";
import { useThreadToolEvents } from "@/state/resources";
import type { ChatViewController } from "./useChatViewController";

export function renderChatViewTranscript(s: ChatViewController) {
  const {
    bot, state, composerDock, computerStarting, selectReply, messages, lookups, lastBotTextId, unreadDivider,
    live, resolveThoughtAnchorFor, thoughtAnchors, growToEnd, mentionPeers, rows, place, editingId, startEdit,
    cancelEdit, submitEdit, lastUserMessage, toolInFlight, popping, focusAcrossRegroup, presenceVisible,
    busySince, regenerate, scrollRef, transcriptRef, topSentinelRef, windowedMessages, hiddenCount,
    laterCount, olderPending, showLater, scrollHandlers, dispatch,
  } = s;
  // Typed tool events (SV-02) turn this thread's tool rows into event lines (UI-13).
  const toolEvents = useThreadToolEvents(bot.threadId);
  // the first message ends the first tasks (UI-53)
  useFirstTasksDone(bot, messages.length > 0);
  // A saved file's card opens the right panel's Library tab on that file
  // (UI-18); an edit line's View opens the Changes tab on it (SV-04).
  const threadId = bot.threadId;
  const openSavedFile = useCallback((path: string) => dispatch({ type: "focusPanelFile", tab: "library", threadId, path }), [dispatch, threadId]);
  const openChangedFile = useCallback((path: string) => dispatch({ type: "focusPanelFile", tab: "changes", threadId, path }), [dispatch, threadId]);
  return (
    <div
      ref={scrollRef}
      className="glass-scroller h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-5 [overflow-anchor:none]"
      // Rows scrolled into view (keyboard focus, the edit box) stop above
      // the docked message box, not under it: the same room the rows get.
      style={{ scrollPaddingBottom: composerDock.pad }}
      {...scrollHandlers}
    >
      <div
        ref={transcriptRef}
        onFocusCapture={focusAcrossRegroup.onFocusCapture}
        onBlurCapture={focusAcrossRegroup.onBlurCapture}
        className="glass-scroller-content mx-auto flex w-full max-w-chat flex-col gap-3"
        style={{ paddingBottom: composerDock.pad }}
        role="log"
        // off: a polite log re-reads every tick and chip while the bot
        // works; TranscriptAnnouncer below speaks once when it is done
        aria-live="off"
        aria-label={t("chat.conversationWith", { name: bot.name })}
      >
        {/* Reverse infinite scroll sentinel and smooth loading indicator */}
        {olderPending ? (
          <div className="flex items-center justify-center gap-2 py-3 text-xs text-ink-tertiary">
            <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            <span>{t("chat.loadingEarlier")}</span>
          </div>
        ) : hiddenCount > 0 || bot.hasMore ? (
          <div ref={topSentinelRef} className="h-2 w-full pointer-events-none" aria-hidden="true" />
        ) : null}
        {windowedMessages.length === 0 && !bot.busy && <EmptyChat bot={bot} />}
        <ChatRowsContext.Provider value={rows}>
          <ToolEventsProvider events={toolEvents}>
          <OpenSavedFileProvider value={openSavedFile}>
          <OpenChangedFileProvider value={openChangedFile}>
          <MessagesList
            messages={windowedMessages}
            transcript={messages}
            lookups={lookups}
            place={place}
            pinnedMessageId={bot.pinnedMessageId}
            today={localDay(Date.now())}
            editingId={editingId}
            lastBotTextId={lastBotTextId}
            emergingId={popping}
            canRetryLast={!bot.busy && Boolean(lastUserMessage)}
            engine={state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId)}
            unreadDividerId={unreadDivider.messageId}
            unreadDividerFading={unreadDivider.fading}
            thoughtAnchors={thoughtAnchors}
            resolveThoughtAnchorFor={resolveThoughtAnchorFor}
            onStartEdit={startEdit}
            onCancelEdit={cancelEdit}
            onSubmitEdit={submitEdit}
            onRegenerate={regenerate}
            onReply={selectReply}
          />
          </OpenChangedFileProvider>
          </OpenSavedFileProvider>
          </ToolEventsProvider>
        </ChatRowsContext.Provider>
        {laterCount > 0 && (
          <div className="flex justify-center">
            <button
              onClick={showLater}
              className="ui-pill"
            >
              {t("chat.showLater", { count: laterCount })}
            </button>
          </div>
        )}
        {computerStarting && (
          <div className="flex justify-start">
            <div className="ui-pill">
              <WorkingDots size={3.5} />
              {computerStarting}
            </div>
          </div>
        )}
        {/* The live slots start over when the thread changes: one key for
            the pair, not the same key on two siblings. */}
        <Fragment key={bot.threadId}>
          {live?.reasoning && <ThoughtSlot threadId={bot.threadId} afterId={null} resolveAnchor={resolveThoughtAnchorFor} />}
          <LiveTurn live={live} botName={bot.name} mentionPeers={mentionPeers} onGrow={growToEnd} />
        </Fragment>
        {/* One neutral anchor per turn: "Working…" until the first real item.
            A running tool row or streamed text is the anchor after that, so
            no mascot, rotating phrase or timer sits beside it. */}
        <TurnPresence
          avatar={null}
          visible={presenceVisible && !live && !toolInFlight}
          seed={`${bot.id}:${bot.threadId ?? ""}:${busySince ?? ""}`}
          quietLabel={t("chat.live.working")}
        />
      </div>
    </div>
  );
}
