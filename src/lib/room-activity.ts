import type { Message } from "@/state/store";
import { isStatusActivity } from "@/lib/activity-runs";
import { failedTurnCause } from "../../shared/failed-turn";
import type { Presence } from "../../shared/api/presence";
import { nowDoing, type PresenceRing } from "@/lib/presence-line";
import { t } from "@/lib/i18n";

/** Whether a room shows this activity chip with tool calls hidden (the
 * default). Failures always show. So does a bot⇄bot comm chip: "Messaged
 * @Ada" is the only trace, where the person is reading, that a teammate
 * was consulted — the 1:1 chat has kept that exemption all along, and a
 * room that dropped it made a silent-by-default exchange an invisible one.
 * An opened-thread chip is the same kind of trace: the only sign, here,
 * that a bot started a thread the person may want to look at. */
export function roomActivityVisible(message: Message, showToolCalls: boolean): boolean {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool) return false;
  // It only ends a helper's row; with that row not loaded it says nothing.
  if (message.roomRequest?.rowOnly) return false;
  if (message.comm || message.threadRef || message.dataResult || isStatusActivity(message)) return true;
  return tool.ok === false || failedTurnCause(tool.name) !== null || showToolCalls;
}

/** A room task's live status on its tab (UI-31): needs you, working, done
 * (closed), or none. `task` is the thread as the sidebar's room row reads
 * it (roomThreadStatuses), so the tab and the sidebar agree. */
export type RoomTaskStatus = "needs_you" | "working" | "done";

export function roomTaskStatus(task: { busy?: boolean; activity?: string; closed?: boolean }): RoomTaskStatus | null {
  if (task.closed) return "done";
  if (task.activity === "waiting-on-you") return "needs_you";
  if (task.busy) return "working";
  return null;
}

/** Whether the thread's done check is met (UI-31): the newest delegated run
 * that reported back to the thread (its result card, 1b-07) ended well and
 * its worker reported the work done. A later run that did not finish the
 * work takes the mark away again. */
export function taskDoneMet(messages: readonly Message[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const card = messages[index]?.runCard;
    if (card) return card.runStatus === "succeeded" && card.outcome === "done";
  }
  return false;
}

/** One member's line in a room's Right now strip (UI-31), from the ring its
 * sidebar row wears and its live presence: what it does now ("Scout:
 * Reading total.ts"), else that it waits for the owner, else where it
 * works ("Builder in Fix failing test"), else that it works or why its last
 * turn failed. An idle member has no line. */
export function rightNowLine(input: {
  name: string;
  ring: PresenceRing | null;
  presence: Presence | null | undefined;
  failure: string | null;
  place: string | null;
}): string | null {
  const { name, ring, presence, failure, place } = input;
  if (!ring) return null;
  const now = nowDoing(ring, presence);
  if (now) return t("room.rightNow.line", { name, text: now });
  if (ring === "needs_you") return t("room.rightNow.waiting", { name });
  if (ring === "failed") return t("room.rightNow.line", { name, text: failure ?? t("canvas.status.failed") });
  if (place) return t("room.rightNow.in", { name, place });
  return t("room.rightNow.working", { name });
}
