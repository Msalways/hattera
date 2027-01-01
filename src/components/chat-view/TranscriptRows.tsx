import { memo } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useShowThreads } from "@/lib/thread-preferences";
import { ChevronRight } from "lucide-react";
import { api, useStore, openNotificationTarget, type Bot, type Message } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { mausColor, normalizeState } from "@/lib/mascot";
import { type PeerLine } from "@/lib/peer-message";
import { ThreadChip } from "../ThreadChip";
import { ToolActivity } from "../ToolActivity";
import { InternalMessage, InternalText } from "../InternalMessage";
import { internalMessageLine } from "@/lib/internal-message";
import { hasRoutineExecutionTask, RoutineRunCard } from "../RoutineRunCard";
import { RenameTitle } from "../RenameTitle";
import { toolPlace, type EffectivePlace } from "@/lib/place";
import { t } from "@/lib/i18n";
import { type ToolTurnState } from "@/lib/tool-rows";
import { useChatRows } from "./rows";
import { useAppSelector, useStoreActions } from "@/state/app-store";
import { ChatWorktreeSwitch } from "./ChatWorktreeSwitch";
import { emptyChatSuggestions, takeSuggestion } from "@/lib/empty-chat";
import { FirstTasks, useFirstTasksDue } from "./FirstTasks";

/** Who wrote a relayed line and how it arrived, above the bubble — the
 * same shape as a room's cluster label. Looked up by id, then by name for
 * rows that predate Message.peerAsk; a peer since renamed or deleted still
 * shows the name the line carries. Renders with its bubble. */
export function PeerLabel({ peer }: { peer: PeerLine }) {
  const { bots } = useChatRows();
  const author =
    bots.find((b) => b.id === peer.botId) ?? bots.find((b) => b.name === peer.name);
  const how =
    peer.delivery === "delegate_bot"
      ? t("chat.peer.delegated")
      : peer.delivery === "start_thread"
        ? t("chat.peer.openedThread")
        : peer.delivery === "coordinate_bots"
          ? t("chat.peer.requested")
          : t("chat.peer.asked");
  return (
    <div className="mb-1 flex items-center gap-1.5 pl-0.5" data-testid="peer-label">
      <BotAvatar
        bot={author ?? { name: peer.name, color: "blue" }}
        state={normalizeState(author?.mascotExpression) ?? "happy"}
        size={16}
        motion="none"
        motionKey={0}
        animated={false}
      />
      <span className="text-[11px] font-medium text-ink-secondary">{peer.name}</span>
      <span className="text-[11px] text-ink-tertiary">· {how}</span>
    </div>
  );
}

/** A tool run: spinner while live, check/cross once settled. */
export const ActivityChip = memo(function ActivityChip({ message, place = "auto", turnState = "active" }: { message: Message; place?: EffectivePlace; turnState?: ToolTurnState }) {
  const { bots, dispatch } = useChatRows();
  const tool = message.tool;
  if (!tool) return null;
  if (message.threadRef) return <ThreadChip message={message} />;
  // bot⇄bot comm chip: opens the channel where the exchange lives
  const comm = message.comm;
  if (comm) {
    const withBot = bots.find((b) => b.id === comm.withBotId);
    return (
      <div className="flex justify-start">
        <button
          onClick={() => dispatch({ type: "select", id: comm.groupId })}
          title={t("chat.openConversationWith", { name: comm.withName })}
          className="ui-pill"
        >
          <BotAvatar bot={withBot ?? { name: comm.withName, color: mausColor(comm.withColor) }} state="happy" size={16} animated={false} />
          <span className="max-w-[480px] truncate">{tool.name}</span>
          <ChevronRight size={13} />
        </button>
      </div>
    );
  }
  const line = internalMessageLine(message);
  if (line) return <InternalMessage line={line} failed={tool.ok === false}><InternalText>{tool.name}</InternalText></InternalMessage>;
  return <ToolActivity tool={tool} turnId={message.turnId} place={toolPlace(tool.name, place)} turnState={turnState} />;
});

/** A routine run's receipt. It opens the run's own thread, so it follows
 * the whole store to know whether that thread is still there. */
export function RoutineRunRow({ message, botId }: { message: Message; botId: string }) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const executionThreadId = message.routineRun?.executionThreadId;
  const canOpen = executionThreadId && state.bots.some((candidate) =>
    candidate.threadId === executionThreadId || hasRoutineExecutionTask(candidate.tasks, executionThreadId)
  );
  return (
    <RoutineRunCard
      message={message}
      onOpen={canOpen && executionThreadId
        ? () => openNotificationTarget(dispatch, { botId, threadId: executionThreadId }, state, showThreads)
        : undefined}
    />
  );
}

/** A conversation with nothing in it yet: who it is with, and a few things
 * to ask (M12). A new bot's chat opens here, not on a greeting it never
 * said. A suggestion goes into the message box to edit or send. The first
 * bot's chat after onboarding shows the first tasks instead (UI-53). */
export function EmptyChat({ bot }: { bot: Bot }) {
  const { dispatch } = useStoreActions();
  const advanced = useAdvancedMode();
  const setup = useAppSelector((state) => Boolean(state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.capabilities?.agentsMcp));
  const firstTasks = useFirstTasksDue(bot);
  if (firstTasks) return <FirstTasks bot={bot} />;
  const suggestions = emptyChatSuggestions(bot, { setup });
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
      <BotAvatar bot={bot} state="idle" size={64} motion="none" motionKey={0} />
      {/* Simple mode renames in the bot's settings only. */}
      {!advanced ? <div className="text-[17px] font-semibold text-ink">{bot.name}</div> : <RenameTitle
        value={bot.name}
        onCommit={(name) => {
          if (window.ogb?.remoteClient?.active) {
            void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
              .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
              .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
          } else {
            dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
          }
        }}
        className="text-[17px] font-semibold text-ink"
        inputClassName="rounded bg-inset px-1.5 py-0.5 text-center text-[17px] font-semibold"
      />}
      <div className="max-w-[360px] text-[14px] text-ink-secondary">
        {bot.description || t("chat.emptyPrompt")}
      </div>
      <div role="group" aria-label={t("chat.empty.suggestions")} data-empty-suggestions className="mt-2 flex max-w-[520px] flex-wrap justify-center gap-2">
        {suggestions.map((suggestion) => (
          <button
            key={suggestion.label}
            type="button"
            className="ui-pill"
            onClick={() => takeSuggestion(`bot:${bot.id}:${bot.threadId}`, suggestion)}
          >
            {suggestion.label}
          </button>
        ))}
      </div>
      {/* Only a bot with a folder can work in a registered project's worktree. */}
      {bot.cwd && <ChatWorktreeSwitch threadId={bot.threadId} />}
    </div>
  );
}
