import { t } from "@/lib/i18n";
import { ChevronRight } from "lucide-react";
import { type Message } from "@/state/store";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";
import { BotAvatar } from "../Avatar";
import { ThreadChip } from "../ThreadChip";
import { ToolActivity } from "../ToolActivity";
import { InternalMessage, InternalText } from "../InternalMessage";
import { internalMessageLine } from "@/lib/internal-message";
import { FailedTurnRow } from "../ChatView";
import { botEngine, failedTurnCause } from "@/lib/failed-turn";
import { cn } from "@/lib/cn";
import { RoomRunCard } from "../RoomRunCard";
import { mausColor } from "@/lib/mascot";

/** One finished tool step in a room. Same pill the 1:1 chat uses, minus the
 * status glyph — a room reads as a conversation, not a build log. A chip
 * that links somewhere ("Posted in #Standup", a bot⇄bot exchange) opens it,
 * as it would in a 1:1 — a receipt the person cannot follow is only half a
 * receipt. When the linked channel IS this room (an ask made from here is
 * mirrored back into it) there is nowhere to go, so it stays a plain,
 * visible pill. A member's failed turn is not a step at all: it is the row a
 * 1:1 chat shows for the same failure, sign-in card and all, for the engine
 * that member ran on. */
export function RoomToolChip({ message, roomId }: { message: Message; roomId?: string }) {
  const state = useAppSelector((store) => ({ bots: store.bots, groups: store.groups, instances: store.instances }), shallowEqual);
  const { dispatch } = useStoreActions();
  const tool = message.tool;
  if (!tool) return null;
  if (message.runCard) return <RoomRunCard message={message} />;
  if (message.threadRef) return <ThreadChip message={message} />;
  if (failedTurnCause(tool.name) !== null) {
    return <FailedTurnRow tool={tool} engine={botEngine(state.bots.find((b) => b.id === message.from?.botId), state.instances)} botId={message.from?.botId} />;
  }
  const comm = message.comm;
  if (comm && comm.groupId !== roomId) {
    const withBot = state.bots.find((b) => b.id === comm.withBotId);
    return (
      <div className="flex justify-start">
        <button
          type="button"
          onClick={() => {
            dispatch({ type: "select", id: comm.groupId });
            const destination = state.groups.find(g => g.id === comm.groupId);
            if (comm.threadId && destination?.tasks?.some(task => task.threadId === comm.threadId)) {
              dispatch({ type: "switchGroupTask", groupId: comm.groupId, threadId: comm.threadId });
            }
          }}
          title={t("room.openBot", { name: comm.withName })}
          className="ui-pill"
        >
          <BotAvatar bot={withBot ?? { name: comm.withName, color: mausColor(comm.withColor) }} state="happy" size={16} animated={false} />
          <span className="max-w-[480px] truncate">{tool.name}</span>
          <ChevronRight size={13} />
        </button>
      </div>
    );
  }
  const line = comm ? null : internalMessageLine(message);
  if (line) return <InternalMessage line={line} failed={tool.ok === false}><InternalText>{tool.name}</InternalText></InternalMessage>;
  if (!comm) return <ToolActivity tool={tool} turnId={message.turnId} />;
  return (
    <div className="flex justify-start">
      <div
        className={cn(
          "ui-pill",
          tool.ok === false && "text-danger",
        )}
      >
        {comm && <BotAvatar bot={state.bots.find(b => b.id === comm.withBotId) ?? { name: comm.withName, color: mausColor(comm.withColor) }} state="happy" size={16} animated={false} />}
        <span className={cn("max-w-[480px] truncate", !comm && "font-mono")}>{tool.name}</span>
      </div>
    </div>
  );
}
