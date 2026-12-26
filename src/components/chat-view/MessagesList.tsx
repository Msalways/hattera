import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { type InstanceInfo, type Message } from "@/state/store";
import { failedTurnCause } from "@/lib/failed-turn";
import { isPureLeakedSystemHarnessMessage } from "../../../shared/system-message-guard.ts";
import { isCancelledTranscriptRow } from "../../../shared/client-cancel";
import { peerLine, peerRequest } from "@/lib/peer-message";
import { DataResultChip } from "../DataResultChip";
import { OptionCard, shouldHideOnboardingCard } from "../OptionCard";
import { ApprovalCard } from "../ApprovalCard";
import { QuestionCard } from "../QuestionCard";
import { ConnectorCard } from "../ConnectorCard";
import { SecretRequestCard } from "../SecretRequestCard";
import { ScreenFrame } from "../ScreenFrame";
import { CompactionChip, DigestChip } from "../DigestChip";
import { CarriedOverLine } from "./CarriedOverLine";
import { TurnEditCard } from "./TurnEditCard";
import { openTurnEdits } from "@/lib/turn-edits";
import { type EffectivePlace } from "@/lib/place";
import { groupTranscript, isStatusActivity, splitRunsAtThoughts } from "@/lib/activity-runs";
import { StatusActivityRow } from "@/components/StatusActivityRow";
import { useMessagesWithNames } from "@/state/model-names";
import { CancelledTurnRow } from "../CancelledTurnRow";
import { ActivityRun } from "../ActivityRun";
import { TurnToolsHeader } from "../TurnToolsHeader";
import { digestsCoveredByHeader, toolTurns, toolTurnStates } from "@/lib/tool-rows";
import { ThoughtSlot } from "../ThoughtBlock";
import { TurnNarrationRun } from "../TurnNarrationRun";
import { NewMessagesDivider } from "../NewMessagesDivider";
import { unreadMessageIds } from "@/lib/unread-divider";
import { localDay, type TranscriptLookups } from "@/lib/transcript-derivations";
import { Bubble } from "./Bubble";
import { FailedTurnRow } from "./FailedRows";
import { DaySeparator, MessageBoundary } from "./MessageParts";
import { ActivityChip, RoutineRunRow } from "./TranscriptRows";
import { useChatRows } from "./rows";
import { currentPlanIds, planItems } from "@/lib/todo-plan";
import { TaskPlan } from "../TaskPlan";

/** The settled transcript, memoized as one unit: it renders when any
 * message on the branch or the chat's ChatRows change. Each row inside is
 * memoized on its own message, so a patched tool chip renders that chip and
 * nothing else. */
export const MessagesList = memo(function MessagesList({
  messages: stored,
  transcript,
  lookups,
  place,
  pinnedMessageId,
  today,
  editingId,
  lastBotTextId,
  emergingId,
  canRetryLast,
  engine,
  unreadDividerId,
  unreadDividerFading,
  thoughtAnchors,
  resolveThoughtAnchorFor,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  onReply,
  turnSummaries,
}: {
  messages: Message[];
  /** Active-branch messages, including ones outside the mounted window. */
  transcript: Message[];
  lookups: TranscriptLookups;
  /** Where this conversation works, for the place icon on screen and page tools. */
  place: EffectivePlace;
  pinnedMessageId?: string;
  /** localDay of now: Today and Yesterday move on at midnight. */
  today: number;
  editingId: string | null;
  lastBotTextId: string | undefined;
  emergingId?: string | null;
  canRetryLast: boolean;
  /** This bot's engine, for rendering setup help on a `setup` error. */
  engine: InstanceInfo | undefined;
  /** The New divider goes above the row holding this message. */
  unreadDividerId: string | null;
  unreadDividerFading: boolean;
  /** Stored messages a thought sits right after (finished ones and the live one). */
  thoughtAnchors: ReadonlySet<string>;
  resolveThoughtAnchorFor: (anchorId: string | undefined, startedAt: number | undefined) => string | null;
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (id: string, text: string) => void;
  onRegenerate: () => void;
  onReply: (message: Message) => void;
  /** Changes in this turn (UI-15): the summary row drawn after the item
   * holding each message id, the last of its turn on screen. */
  turnSummaries?: ReadonlyMap<string, ReactNode>;
}) {
  const { botId, threadId, botName, focus, showToolCalls, locale, busy } = useChatRows();
  const messages = useMessagesWithNames(stored);
  // Finished tool chips become compact runs; settled assistant narration
  // becomes one reversible turn row while the terminal answer stays visible.
  // The locale refreshes the turn labels when the language changes.
  // With tool rows shown the narration stays in stream order beside them; the
  // "Worked" fold would be a second activity anchor over the same turn.
  const items = useMemo(
    () => splitRunsAtThoughts(groupTranscript(messages, !showToolCalls), thoughtAnchors),
    [messages, locale, showToolCalls, thoughtAnchors],
  );
  const toolStates = useMemo(() => toolTurnStates(messages, busy), [messages, busy]);
  const currentPlans = useMemo(() => currentPlanIds(messages), [messages]);
  const turnEdits = useMemo(() => openTurnEdits(messages), [messages]);
  const coveredDigests = useMemo(() => digestsCoveredByHeader(messages), [messages]);
  const newestMessageId = messages.at(-1)?.id;
  const turns = useMemo(() => toolTurns(messages), [messages]);
  // The quiet transcript (tool steps off, the default) keeps one line per
  // turn ("4 steps, 1 failed") that opens to its steps. Only finished,
  // successful steps and the turn's progress narration fold away: a failed or
  // unfinished step is always drawn. With every step on, nothing folds.
  const [openTurns, setOpenTurns] = useState<ReadonlySet<string>>(() => new Set());
  const toggleTurn = useCallback((head: string) => setOpenTurns((open) => {
    const next = new Set(open);
    if (!next.delete(head)) next.add(head);
    return next;
  }), []);
  let newestUserMessageId: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !newestUserMessageId; i--) {
    if (messages[i]!.role === "user") newestUserMessageId = messages[i]!.id;
  }
  // A search hit inside a folded run has to open it: the fold keeps the
  // row out of the DOM, and there is nothing for the scroll to land on.
  const focusedId = focus && !focus.consumed ? focus.messageId : null;
  const focusedHead = focusedId ? turns.headOf.get(focusedId) : undefined;
  /** Whether a message's turn has its finished steps folded away. */
  const folded = (id: string) => {
    if (showToolCalls) return false;
    const head = turns.headOf.get(id);
    return head !== undefined && !openTurns.has(head) && head !== focusedHead;
  };
  const header = (head: Message) => {
    const steps = turns.steps.get(head.id)!;
    return showToolCalls
      ? <TurnToolsHeader count={steps.count} />
      : <TurnToolsHeader count={steps.count} failed={steps.failed} open={!folded(head.id)} onToggle={() => toggleTurn(head.id)} />;
  };
  const unreadIds = useMemo(() => unreadMessageIds(messages, unreadDividerId), [messages, unreadDividerId]);
  let dividerPlaced = false;
  const dividerAbove = (rows: readonly Message[]) => {
    if (!unreadIds || dividerPlaced || !rows.some((row) => unreadIds.has(row.id))) return null;
    dividerPlaced = true;
    return <NewMessagesDivider fading={unreadDividerFading} />;
  };
  // Thoughts sit in the stream, right after the item holding the message the
  // thinking began after.
  // The turn header (tool count) belongs at the top of its turn: when the
  // thinking hangs off the request row, the header goes above it.
  const hoistedHeaders = new Set<string>();
  const headerOf = (item: (typeof items)[number] | undefined) => {
    const head = item && (item.kind === "message" ? item.message : item.messages[0]);
    return head && turns.steps.get(head.id) ? head : undefined;
  };
  const thoughtsAfter = (item: (typeof items)[number], node: ReactNode, next?: (typeof items)[number]) => {
    const ids = item.kind === "message" ? [item.message.id] : item.messages.map((message) => message.id);
    const here = thoughtAnchors.size ? ids.filter((id) => thoughtAnchors.has(id)) : [];
    if (!here.length) return node;
    const head = item.kind === "message" && item.message.role === "user" ? headerOf(next) : undefined;
    if (head) hoistedHeaders.add(head.id);
    return (
      <Fragment key={item.kind === "message" ? item.message.id : item.id}>
        {node}
        {head && header(head)}
        {here.map((id) => <ThoughtSlot key={`${threadId}:${id}`} threadId={threadId} afterId={id} resolveAnchor={resolveThoughtAnchorFor} />)}
      </Fragment>
    );
  };
  // The summary is a sibling with its own key, so the item's row keeps its
  // identity (and its open state) when a settled turn's summary appears.
  const withTurnSummary = (item: (typeof items)[number], node: ReactNode): ReactNode[] => {
    if (!turnSummaries?.size) return [node];
    const ids = item.kind === "message" ? [item.message.id] : item.messages.map((message) => message.id);
    return [node, ...ids.flatMap((id) => {
      const summary = turnSummaries.get(id);
      return summary ? [<Fragment key={`turn-changes:${id}`}>{summary}</Fragment>] : [];
    })];
  };
  return (
    <>
      {items.flatMap((item, i) => withTurnSummary(item, thoughtsAfter(item, ((item: (typeof items)[number], i: number) => {
        const previous = items[i - 1];
        const prev = previous && (previous.kind === "message" ? previous.message : previous.messages.at(-1));
        const first = item.kind === "message" ? item.message : item.messages[0];
        const newDay = !prev || localDay(prev.at) !== localDay(first.at);
        const divider = dividerAbove(item.kind === "message" ? [item.message] : item.messages);
        const toolsHeader = headerOf(item) && !hoistedHeaders.has(first.id) ? header(first) : null;
        if (item.kind === "turn") {
          // A turn that used tools has its own step line: the narration
          // opens and folds with it, so one turn never shows two disclosures.
          if (turns.headOf.has(first.id)) {
            return (
              <div key={item.id} className="contents">
                {newDay && <DaySeparator at={first.at} today={today} />}
                {divider}
                {toolsHeader}
                {!folded(first.id) && item.messages.map((message) => (
                  <div key={message.id} className="contents" data-mid={message.id}>
                    <Bubble
                      message={message}
                      editing={false}
                      pinned={message.id === pinnedMessageId}
                      onStartEdit={onStartEdit}
                      onCancelEdit={onCancelEdit}
                      onSubmitEdit={onSubmitEdit}
                      replyTarget={lookups.replyTarget(message)}
                      onReply={onReply}
                    />
                  </div>
                ))}
              </div>
            );
          }
          return (
            <div key={item.id} className="contents">
              {newDay && <DaySeparator at={first.at} today={today} />}
              {divider}
              <TurnNarrationRun
                label={item.label}
                forceOpen={item.messages.some((message) => message.id === focusedId)}
              >
                {item.messages.map((message) => (
                  <div key={message.id} className="contents" data-mid={message.id}>
                    <Bubble
                      message={message}
                      editing={false}
                      pinned={message.id === pinnedMessageId}
                      onStartEdit={onStartEdit}
                      onCancelEdit={onCancelEdit}
                      onSubmitEdit={onSubmitEdit}
                      replyTarget={lookups.replyTarget(message)}
                      onReply={onReply}
                    />
                  </div>
                ))}
              </TurnNarrationRun>
            </div>
          );
        }
        if (item.kind === "run") {
          // Folded steps still carry the divider (the reply under them is
          // new) and the turn's step line.
          if (folded(first.id)) return (divider || toolsHeader) && <div key={item.id} className="contents">{divider}{toolsHeader}</div>;
          return (
            <div key={item.id} className="contents">
              {newDay && <DaySeparator at={first.at} today={today} />}
              {divider}
              {toolsHeader}
              <ActivityRun messages={item.messages} focusedId={focusedId} renderStep={(step) => <ActivityChip message={step} place={place} turnState={toolStates.get(step.id) ?? "unknown"} />} />
            </div>
          );
        }
        const m = item.message;
        const row = (() => {
          // A client abort is a stop, not a failure. Legacy rows still store
          // the provider's sentence or an error row; both read as this line.
          if (isCancelledTranscriptRow(m)) {
            return (
              <CancelledTurnRow
                onRetry={m.id === lookups.retryableId && canRetryLast ? onRegenerate : undefined}
              />
            );
          }
          switch (m.kind) {
            case "secret":
              return m.secret ? <SecretRequestCard botId={botId} threadId={threadId} message={m} /> : null;
            case "connector":
              return m.connector ? <ConnectorCard botId={botId} threadId={threadId} message={m} /> : null;
            case "options": {
              // a live permission ask gets the approval box; a structured
              // ask gets the question box; anything else keeps the list
              // card. The first-run quiz drops out once they talk.
              // Cards are bot-authored and persisted, so one that will not
              // draw must fall back to its text on every open, not take the
              // whole page down every time this chat is selected.
              // Two or more open edits of one turn read as one card, drawn
              // where the first was asked (UI-14).
              const edits = turnEdits.get(m.id);
              if (edits) {
                return edits.cards[0]!.id === m.id ? (
                  <MessageBoundary fallbackText={m.card?.subtitle || m.card?.title || ""}>
                    <TurnEditCard group={edits} threadId={threadId} bot={{ name: botName }} />
                  </MessageBoundary>
                ) : null;
              }
              const card = m.card?.requestId && m.card.questionRequest ? (
                <QuestionCard threadId={threadId} bot={{ name: botName }} message={m} />
              ) : m.card?.requestId && m.card.tool ? (
                <ApprovalCard bot={{ name: botName }} message={m} threadId={threadId} />
              ) : shouldHideOnboardingCard(m, transcript) ? null : (
                <OptionCard botId={botId} threadId={threadId} message={m} />
              );
              if (!card) return null;
              return (
                <MessageBoundary fallbackText={m.card?.subtitle || m.card?.title || ""}>
                  {card}
                </MessageBoundary>
              );
            }
            case "routine.run":
              return <RoutineRunRow message={m} botId={botId} />;
            case "activity": {
              // a Data receipt first: its title is a person's words, never a status or error marker
              if (m.dataResult) return <DataResultChip message={m} />;
              if (isStatusActivity(m)) return <StatusActivityRow message={m} />;
              // the engine's task list (K1): its newest version, as a checklist
              const plan = planItems(m);
              if (plan) return currentPlans.has(m.id) ? <TaskPlan items={plan} /> : null;
              // a failed turn is an error, not a tool run — render it as one.
              // bot⇄bot comm chips and opened-thread chips stay because they
              // link to another conversation.
              // a finished, successful step folds into its turn's step line.
              if (m.tool && failedTurnCause(m.tool.name) !== null) {
                return (
                  <FailedTurnRow
                    tool={m.tool}
                    engine={engine}
                    botId={botId}
                    threadId={threadId}
                    onRetry={m.id === lookups.retryableId && canRetryLast ? onRegenerate : undefined}
                  />
                );
              }
              if (!m.comm && !m.threadRef && (m.tool ? m.tool.ok === true && folded(m.id) : !showToolCalls)) return null;
              return <ActivityChip message={m} place={place} turnState={toolStates.get(m.id) ?? "unknown"} />;
            }
            case "digest":
              // the summary of the turn's tool chips: shown under the same setting
              return showToolCalls && !coveredDigests.has(m.id) ? <DigestChip message={m} /> : null;
            case "compaction":
              return <CompactionChip message={m} botName={botName} />;
            case "screen":
              return <ScreenFrame threadId={threadId} message={m} />;
            default: {
              // a fresh thread's carried summary (SV-07): a line, not a reply
              if (m.carriedFrom) return <CarriedOverLine message={m} botName={botName} />;
              const peer = peerLine(m) ?? peerRequest(m, botId);
              const user = m.role === "user" && !peer;
              if (!user && isPureLeakedSystemHarnessMessage(m.text) && !m.attachments?.length) {
                return null;
              }
              return (
                <Bubble
                  message={m}
                  emerging={m.id === emergingId}
                  eagerAttachments={m.id === newestMessageId || m.id === newestUserMessageId}
                  editing={editingId === m.id}
                  pinned={m.id === pinnedMessageId}
                  versions={lookups.editVersions(m)}
                  onStartEdit={onStartEdit}
                  onCancelEdit={onCancelEdit}
                  onSubmitEdit={onSubmitEdit}
                  // only the last answer offers Retry, and only when there is
                  // a question of yours to ask again (a greeting has none);
                  // the others keep their props when this callback changes
                  onRegenerate={m.id === lastBotTextId && canRetryLast ? onRegenerate : undefined}
                  replyTarget={lookups.replyTarget(m)}
                  onReply={onReply}
                />
              );
            }
          }
        })();
        if (!row) return (divider || toolsHeader) && <div key={m.id} className="contents">{divider}{toolsHeader}</div>;
        return (
          <div key={m.id} className="contents" data-mid={m.id}>
            {newDay && <DaySeparator at={m.at} today={today} />}
            {divider}
            {toolsHeader}
            {row}
          </div>
        );
      })(item, i), items[i + 1])))}
    </>
  );
});
