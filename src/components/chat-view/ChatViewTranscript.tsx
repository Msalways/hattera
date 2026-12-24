import { Fragment, useCallback, useMemo, type ReactNode } from "react";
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
import { useOpenThreadChanges } from "@/state/changes";
import { useWorkMode } from "@/lib/work-mode";
import { turnSummaryAnchors } from "@/lib/turn-summary";
import { TurnChanges } from "../changes/TurnChanges";
import { TurnRun } from "../TurnRun";
import { appendComposerDraft } from "@/lib/drafts";
import { askText, runSkill, showRun, skillPrompt } from "@/lib/verify-steps";
import { CodeRefContext, resolveCodeRef, type CodeRefTarget } from "@/lib/code-refs";
import type { ChatViewController } from "./useChatViewController";

export function renderChatViewTranscript(s: ChatViewController) {
  const {
    bot, state, composerDock, computerStarting, selectReply, messages, lookups, lastBotTextId, unreadDivider,
    live, resolveThoughtAnchorFor, thoughtAnchors, growToEnd, mentionPeers, rows, place, editingId, startEdit,
    cancelEdit, submitEdit, lastUserMessage, toolInFlight, popping, focusAcrossRegroup, presenceVisible,
    busySince, regenerate, scrollRef, transcriptRef, topSentinelRef, windowedMessages, hiddenCount,
    laterCount, olderPending, showLater, scrollHandlers, dispatch, recordedRun, canSaveRun, showRunCard,
    composerDockRef, transcriptKey,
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
  // Changes in this turn (UI-15): a summary row after the last message on
  // screen of each kept turn of this thread.
  const changes = useOpenThreadChanges();
  const workMode = useWorkMode();
  const kept = changes?.state.status === "ready" && changes.state.changes.tracked ? changes.state.changes.turns : null;
  const reloadChanges = changes?.reload;
  const changeRows = useMemo(() => {
    const out = new Map<string, ReactNode>();
    if (!kept || !reloadChanges) return out;
    for (const [messageId, turn] of turnSummaryAnchors(windowedMessages, kept)) {
      out.set(messageId, <TurnChanges key={turn.turnId} turn={turn} botId={bot.id} threadId={threadId} mode={workMode} reload={reloadChanges} />);
    }
    return out;
  }, [kept, reloadChanges, windowedMessages, bot.id, threadId, workMode]);
  // The current ask's commands (the Commands row): once the run is worth a
  // row (a verified step, or more than one command), after the ask's last
  // message, when that message is on screen. They sit in the turn's footer
  // under its Changes row, one group with no gap, so the run reads as part
  // of the turn that ran it. Save fills this thread's composer with the run
  // and the person's request and hands the caret over; nothing is sent.
  const runAnchor = recordedRun.length > 0 && showRunCard && showRun(recordedRun) ? messages.at(-1)?.id : undefined;
  const runSkillState = useMemo(() => runSkill(messages, recordedRun), [messages, recordedRun]);
  const turnSummaries = useMemo(() => {
    if (!runAnchor || !windowedMessages.some((message) => message.id === runAnchor)) return changeRows;
    const out = new Map(changeRows);
    out.set(runAnchor, (
      <div key={`turn-footer:${runAnchor}`} data-turn-footer className="flex w-full flex-col">
        {changeRows.get(runAnchor)}
        <TurnRun
          key={`${transcriptKey}:${recordedRun[0]!.id}`}
          steps={recordedRun}
          canSave={canSaveRun}
          skill={runSkillState}
          onSave={() => {
            appendComposerDraft(`bot:${bot.id}:${threadId}`, skillPrompt(recordedRun, askText(messages)));
            composerDockRef.current?.querySelector("textarea")?.focus();
          }}
        />
      </div>
    ));
    return out;
  }, [changeRows, runAnchor, windowedMessages, transcriptKey, recordedRun, canSaveRun, runSkillState, bot.id, threadId, messages, composerDockRef]);
  // UI-42: a reply's "total.ts line 14" opens Changes at that line, for a
  // file this chat changed, in Code mode where the Changes tab is.
  const changedPaths = useMemo(() => (kept ? [...new Set(kept.flatMap((turn) => turn.files.map((file) => file.path)))] : []), [kept]);
  const codeRefs = useMemo<CodeRefTarget | null>(() => (workMode === "code" && changedPaths.length > 0 ? {
    resolve: (path) => resolveCodeRef(path, changedPaths),
    open: (path, line) => dispatch({ type: "focusPanelFile", tab: "changes", threadId, path, ...(line !== undefined ? { line } : {}) }),
  } : null), [workMode, changedPaths, dispatch, threadId]);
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
          <CodeRefContext.Provider value={codeRefs}>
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
            turnSummaries={turnSummaries}
          />
          </CodeRefContext.Provider>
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
