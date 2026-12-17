import { VerifyCard } from "../VerifyCard";
import { askText, runSkill, showRun, skillPrompt } from "@/lib/verify-steps";
import { Composer } from "../Composer";
import { ModelChoiceNotice } from "../ModelChoiceNotice";
import { modelChoiceNeeded } from "../../../shared/wire";
import { threadModelRouted } from "../../../shared/thread-model";
import { CitationSelectionToolbar } from "../CitationUI";
import { LiveCallBar } from "../LiveCallBar";
import { appendComposerDraft, appendDraftAttachments } from "@/lib/drafts";
import { NewConversationInstead } from "./ChatStrips";
import type { ChatViewController } from "./useChatViewController";

export function renderChatViewDock(s: ChatViewController) {
  const {
    bot, dispatch, composerDockRef, canWrite, replyTo, clearReply, consumeReply, restoreReply, messages,
    recordedRun, canSaveRun, runDismissed, setRunDismissed, lastRunStep, showRunCard, setEditingId,
    lastUserMessage, lastUserMessageHasAttachments, scrollRef, transcriptKey, profile,
  } = s;
  return (
    // The dock never reaches up under the header: a long draft grows the
    // composer, and the run card above it gives way (its step list scrolls)
    // instead of sliding its own controls beneath the header's glass, where
    // nothing can be clicked. --glass-top is the top bar's measured height.
    <div ref={composerDockRef} className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] flex max-h-[calc(100%-var(--glass-top,0px))] flex-col">
    {/* The transcript's reading column (M15), plus the 1.25rem gutters
        the dock's rows keep on each side, so the message box lines up with
        the bubbles above it. A column too, so the run card can give way. */}
    <div className="mx-auto flex min-h-0 w-full max-w-[calc(var(--container-chat)+2.5rem)] flex-col">
    {/* The bot's run in this ask as a checklist, once it is worth one (a
        verified step, or more than one command). Save fills this thread's
        composer with the run and the person's request and hands the caret
        over; the person adds context and sends — nothing is sent from
        here. In the dock so its height is measured with the composer's:
        the transcript pad, the jump pill and bottom-follow all move with
        it. */}
    {lastRunStep && showRun(recordedRun) && showRunCard && runDismissed.get(transcriptKey) !== lastRunStep.id && (
      <div className="flex min-h-0 justify-end px-5 pb-2">
        <VerifyCard
          key={transcriptKey}
          steps={recordedRun}
          canSave={canSaveRun}
          skill={runSkill(messages, recordedRun)}
          onDismiss={() => setRunDismissed((current) => new Map(current).set(transcriptKey, lastRunStep.id))}
          onSave={() => {
            appendComposerDraft(`bot:${bot.id}:${bot.threadId}`, skillPrompt(recordedRun, askText(messages)));
            composerDockRef.current?.querySelector("textarea")?.focus();
          }}
        />
      </div>
    )}
    {/* A Live call on this chat: its controls and captions sit above the
        composer so the transcript stays in view. In the dock, so the
        transcript pad grows with it. */}
    <LiveCallBar bot={bot} />
    {/* A conversation whose model the router picks (A6) needs no model of the bot's own. */}
    {canWrite !== false && modelChoiceNeeded(bot.modelSelection) && !threadModelRouted(profile, bot.threadId) && (
      <ModelChoiceNotice botName={bot.name} onChoose={() => dispatch({ type: "toggleSettings", open: true, section: "model", botId: bot.id })} />
    )}
    {canWrite === false ? (
      <NewConversationInstead onNew={() => dispatch({ type: "newTask", botId: bot.id })} />
    ) : (
    <Composer
      key={bot.threadId}
      bot={profile}
      replyTo={replyTo}
      onClearReply={clearReply}
      onConsumeReply={consumeReply}
      onRestoreReply={restoreReply}
      onEditLast={lastUserMessage && !lastUserMessageHasAttachments && !bot.busy && !lastUserMessage.id.startsWith("optimistic-")
        ? () => setEditingId(lastUserMessage.id)
        : undefined}
    />
    )}
    {canWrite !== false && (
    <CitationSelectionToolbar
      key={`${bot.id}:${bot.threadId}`}
      viewportRef={scrollRef}
      onAdd={(citation) => appendDraftAttachments(`bot:${citation.source.ownerId}:${citation.source.threadId}`, [citation])}
    />
    )}
    </div>
    </div>
  );
}
