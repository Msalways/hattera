import { memo, useCallback, useMemo } from "react";
import { useShowThreads } from "@/lib/thread-preferences";
import { useStore, formatTime, openNotificationTarget, type Bot, type Group, type Message } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { ScreenFrame } from "../ScreenFrame";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { CompactionChip, DigestChip } from "../DigestChip";
import { ToolEventsProvider } from "../ToolEvents";
import { roomActivityVisible } from "@/lib/room-activity";
import { StatusActivityRow } from "@/components/StatusActivityRow";
import { useMessagesWithNames } from "@/state/model-names";
import { normalizeState } from "@/lib/mascot";
import { MessageBoundary } from "../ChatView";
import { CancelledTurnRow } from "../CancelledTurnRow";
import { isCancelledTranscriptRow } from "../../../shared/client-cancel";
import { roomRetryRequest } from "@/lib/room-retry";
import { isPureLeakedSystemHarnessMessage } from "../../../shared/system-message-guard.ts";
import { ConnectorCard } from "../ConnectorCard";
import { SecretRequestCard } from "../SecretRequestCard";
import { hasRoutineExecutionTask, RoutineRunCard } from "../RoutineRunCard";
import { GoalRunCard } from "../GoalRunCard";
import { OptionCard } from "../OptionCard";
import { ApprovalCard } from "../ApprovalCard";
import { QuestionCard } from "../QuestionCard";
import { groupActivityRuns, isStatusActivity } from "@/lib/activity-runs";
import { ActivityRun } from "../ActivityRun";
import { unreadMessageIds } from "@/lib/unread-divider";
import { NewMessagesDivider } from "../NewMessagesDivider";
import { DataResultChip } from "../DataResultChip";
import { dayLabel, localDay } from "@/lib/transcript-derivations";
import { RoomTextMessage } from "./RoomTextMessage";
import { RoomToolChip } from "./RoomToolChip";
import { HandoffRows } from "./HandoffRows";
import { TurnEditCard } from "../chat-view/TurnEditCard";
import { openTurnEdits } from "@/lib/turn-edits";
import { isReceipt } from "@/lib/receipts";
import { roomHandoffs } from "@/lib/room-handoffs";

/** 16px profile avatar + name, shown once per sender cluster. */
function ClusterLabel({ bot, name, color }: { bot?: Bot; name: string; color: string }) {
  return (
    <div className="mt-1 flex items-center gap-1.5 pl-0.5">
      <BotAvatar
        bot={bot ?? { name, color: color as Bot["color"] }}
        state={normalizeState(bot?.mascotExpression) ?? "happy"}
        size={16}
        motion="none"
        motionKey={0}
        animated={false}
      />
      <span className="text-[11px] font-medium text-ink-secondary">{name}</span>
    </div>
  );
}

export const Transcript = memo(function Transcript({
  group,
  members,
  messages: stored,
  transcript,
  emergingId,
  unreadDividerId = null,
  unreadDividerFading = false,
  onReply,
}: {
  group: Group;
  members: Bot[];
  /** Invalidate the memoized transcript when only the language changes. */
  locale: string;
  /** The windowed suffix of group.messages — the boundary lives in GroupView. */
  messages: Message[];
  /** Full room transcript, used to resolve quoted messages outside the mounted window. */
  transcript: Message[];
  emergingId?: string | null;
  /** The New divider goes above the row holding this message. */
  unreadDividerId?: string | null;
  unreadDividerFading?: boolean;
  onReply: (message: Message) => void;
}) {
  const { state, dispatch } = useStore();
  const messages = useMessagesWithNames(stored);
  const showThreads = useShowThreads();
  const showToolCalls = showToolCallsEnabled(state.config);
  // Members run turns in threads of their own; their typed tool events
  // (SV-02) draw the same event lines a bot chat does (UI-13).
  const toolEventsByThread = state.toolEvents;
  const toolEvents = useMemo(() => Object.values(toolEventsByThread ?? {}).flat(), [toolEventsByThread]);
  const memberOf = (id?: string) => members.find((b) => b.id === id);
  // UI-32: the lead's handoffs as helper rows, numbered as rounds inside a
  // discussion. Read over the whole thread, so a round keeps its number when
  // earlier rows are scrolled out of the window.
  const discussion = group.tasks?.find((task) => task.threadId === group.threadId)?.discussion;
  const handoffs = useMemo(() => roomHandoffs(transcript, (botId) => members.find((member) => member.id === botId)?.name, discussion),
    [transcript, members, discussion]);
  // Two or more open edits of one member's turn read as one card (UI-14).
  const turnEdits = useMemo(() => openTurnEdits(messages), [messages]);
  // Several bots working at once turn a room into a wall of chips; fold the
  // finished ones the same way a 1:1 chat does. A result line drawn in its
  // handoff's helper row is not drawn again.
  const items = useMemo(() => groupActivityRuns(messages.filter(message => !handoffs.folded.has(message.id) &&
    (message.kind !== "activity" || roomActivityVisible(message, showToolCalls)))), [messages, showToolCalls, handoffs]);
  const newestMessageId = messages.at(-1)?.id;
  const newestUserMessageId = [...messages].reverse().find((message) => message.role === "user")?.id;
  const roomBusy = Boolean(group.busyBotId || group.working);
  let retryableId: string | undefined;
  let retryableIndex = -1;
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const candidate = transcript[index];
    if (candidate && !isReceipt(candidate)) {
      retryableId = candidate.id;
      retryableIndex = index;
      break;
    }
  }
  // Only the newest row can retry, and it resends the request its own turn
  // answered, files included.
  const retryRequest = useMemo(() => {
    const newest = transcript[retryableIndex];
    return newest && isCancelledTranscriptRow(newest) ? roomRetryRequest(transcript, retryableIndex) : null;
  }, [transcript, retryableIndex]);
  const retryRoom = useCallback(() => {
    if (!retryRequest || roomBusy) return;
    dispatch({
      type: "sendGroup",
      groupId: group.id,
      text: retryRequest.text,
      threadId: group.threadId,
      mode: retryRequest.mode,
      ...(retryRequest.replyToId ? { replyToId: retryRequest.replyToId } : {}),
    });
  }, [dispatch, group.id, group.threadId, retryRequest, roomBusy]);
  const focus = state.focusMessage;
  const focusedId = focus && !focus.consumed && focus.threadId === group.threadId ? focus.messageId : null;
  // The divider sits above the first drawn row from its message on; hidden
  // tool lines are not items here.
  const unreadIds = useMemo(() => unreadMessageIds(messages, unreadDividerId), [messages, unreadDividerId]);
  let dividerPlaced = false;
  const dividerAbove = (rows: readonly Message[]) => {
    if (!unreadIds || dividerPlaced || !rows.some((row) => unreadIds.has(row.id))) return null;
    dividerPlaced = true;
    return <NewMessagesDivider fading={unreadDividerFading} />;
  };
  return (
    <ToolEventsProvider events={toolEvents}>
      {items.map((item, i) => {
        const previous = items[i - 1];
        const prev = previous && (previous.kind === "run" ? previous.messages.at(-1) : previous.message);
        const first = item.kind === "run" ? item.messages[0] : item.message;
        const newDay = !prev || localDay(prev.at) !== localDay(first.at);
        const divider = dividerAbove(item.kind === "run" ? item.messages : [item.message]);
        if (item.kind === "run") {
          if (!showToolCalls) return divider && <div key={item.id} className="contents">{divider}</div>;
          const cluster = !prev || prev.role !== first.role || prev.from?.botId !== first.from?.botId || newDay;
          return (
            <div key={item.id} className="contents">
              {newDay && (
                <div className="py-3 text-center text-[13px] text-ink-secondary">
                  {dayLabel(first.at)} {formatTime(first.at)}
                </div>
              )}
              {divider}
              {first.from && cluster && (
                <ClusterLabel bot={memberOf(first.from.botId)} name={first.from.name} color={first.from.color} />
              )}
              <ActivityRun messages={item.messages} focusedId={focusedId} renderStep={(step) => <RoomToolChip message={step} />} />
            </div>
          );
        }
        const m = item.message;
        const user = m.role === "user";
        const newCluster = !prev || prev.role !== m.role || prev.from?.botId !== m.from?.botId || Boolean(prev.comm) || newDay;
        const routineOwner = m.kind === "routine.run" ? memberOf(m.from?.botId) : undefined;
        const routineExecutionThreadId = m.routineRun?.executionThreadId;
        const routineTarget = routineOwner && hasRoutineExecutionTask(routineOwner.tasks, routineExecutionThreadId)
          ? { botId: routineOwner.id, threadId: routineExecutionThreadId }
          : undefined;
        const canRetryRoom = m.id === retryableId && retryRequest !== null && !roomBusy;
        const row = isCancelledTranscriptRow(m) ? (
          // Rooms have no edit fork, so Retry is the room's own send.
          <CancelledTurnRow onRetry={canRetryRoom ? retryRoom : undefined} />
        ) :
          // a member can hit a permission ask mid-turn; without this the
          // card never rendered here and the bot waited out its timeout.
          // `tool` distinguishes a permission from a QUESTION — a question
          // only accepts an "answer", so routing it to the approval box
          // would offer an Allow the broker rejects. A structured ask is
          // one of those questions, and answers in its own card.
          m.kind === "text" && m.roomRequest?.phase === "request" && handoffs.byRequest.has(m.roomRequest.id) ? (
            <HandoffRows handoff={handoffs.byRequest.get(m.roomRequest.id)!} members={members} />
          ) : m.kind === "options" && turnEdits.has(m.id) ? (
            // The card is drawn where the turn's first edit was asked.
            turnEdits.get(m.id)!.cards[0]!.id === m.id ? (
              <div className="flex justify-start">
                <MessageBoundary fallbackText={m.card?.subtitle || m.card?.title || ""}>
                  <TurnEditCard group={turnEdits.get(m.id)!} threadId={group.threadId} bot={{ name: m.from?.name ?? memberOf(m.from?.botId)?.name ?? "" }} />
                </MessageBoundary>
              </div>
            ) : null
          ) : m.kind === "secret" && m.secret && m.from?.botId ? (
            <SecretRequestCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "connector" && m.connector && m.from?.botId ? (
            <ConnectorCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "options" && m.card?.requestId && m.card.questionRequest ? (
            <div className="flex justify-start">
              <MessageBoundary fallbackText={m.card.subtitle || m.card.title || ""}>
                <QuestionCard threadId={group.threadId} bot={memberOf(m.from?.botId)} message={m} />
              </MessageBoundary>
            </div>
          ) : m.kind === "options" && m.card?.requestId && m.card.tool ? (
            <div className="flex justify-start">
              <MessageBoundary fallbackText={m.card.subtitle || m.card.title || ""}>
                <ApprovalCard bot={memberOf(m.from?.botId)} message={m} threadId={group.threadId} />
              </MessageBoundary>
            </div>
          ) : m.kind === "options" && m.card && m.from?.botId ? (
            // a QUESTION from a member. Without this branch the card fell
            // through to null: invisible on screen, and the asking bot sat
            // there until its 15-minute timeout answered for you
            <div className="flex justify-start">
              <MessageBoundary fallbackText={m.card.subtitle || m.card.title || ""}>
                <OptionCard botId={m.from.botId} threadId={group.threadId} groupId={group.id} message={m} />
              </MessageBoundary>
            </div>
          ) : m.kind === "goal.run" ? (
            <div className="flex justify-start">
              <GoalRunCard message={m} />
            </div>
          ) : m.kind === "routine.run" ? (
            <div className="flex justify-start">
              <RoutineRunCard
                message={m}
                onOpen={routineTarget
                  ? () => openNotificationTarget(dispatch, routineTarget, state, showThreads)
                  : undefined}
              />
            </div>
          ) : m.kind === "activity" && m.tool ? (
            roomActivityVisible(m, showToolCalls) ? (
              m.dataResult ? <DataResultChip message={m} /> : isStatusActivity(m) ? <StatusActivityRow message={m} /> : <RoomToolChip message={m} roomId={group.id} />
            ) : null
          ) : m.kind === "screen" ? (
            <ScreenFrame threadId={group.threadId} message={m} />
          ) : m.kind === "compaction" ? (
            <CompactionChip message={m} />
          ) : m.kind === "digest" ? (
            showToolCalls ? <DigestChip message={m} /> : null
          ) : m.kind === "text" && (m.text || m.attachments?.length) ? (
            !user && isPureLeakedSystemHarnessMessage(m.text) && !m.attachments?.length ? null : (
              <RoomTextMessage
                group={group}
                message={m}
                members={members}
                transcript={transcript}
                emerging={m.id === emergingId}
                eager={m.id === newestMessageId || m.id === newestUserMessageId}
                onReply={onReply}
              />
            )
          ) : null;
        if (!row) return divider && <div key={m.id} className="contents">{divider}</div>;
        return (
          <div key={m.id} className="contents" data-mid={m.id}>
            {newDay && (
              <div className="py-3 text-center text-[13px] text-ink-secondary">
                {dayLabel(m.at)} {formatTime(m.at)}
              </div>
            )}
            {divider}
            {user && m.shared?.remote && <div className="mt-1 text-right text-[11px] font-medium text-ink-secondary">{m.shared.author}</div>}
            {!user && m.from && newCluster && !(m.kind === "activity" && m.comm) && (
              <ClusterLabel bot={memberOf(m.from.botId)} name={m.from.name} color={m.from.color} />
            )}
            {row}
          </div>
        );
      })}
    </ToolEventsProvider>
  );
});
