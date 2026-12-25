// Commands waiting for the owner in one thread, as the Terminal shows them
// (UI-41 on the computer, UI-61 on the phone): the Needs you items that ask
// the owner to decide in that thread, oldest first, with Allow once and Deny
// sending the same answer as the card in the thread and the Needs you tray
// (decideRequest), so answering in one place clears it in the others.
import { useMemo, useState } from "react";
import { useStoreActions } from "@/state/app-store";
import { useNeedsYou } from "@/state/resources";
import type { NeedsYouItem } from "../../../shared/api/needs-you";
import { mainAction } from "../needs-you/needs-you-items";

/** A command waiting for the owner in this thread. */
export interface WaitingCommand {
  itemId: string;
  threadId: string;
  requestId: string;
  botId?: string;
  text: string;
  /** It takes no one-time yes: answered on its card, not here. */
  notOnce?: true;
}

/** The approvals waiting in `threadId`, oldest first. */
export function waitingCommands(threadId: string, items: readonly NeedsYouItem[] | null): WaitingCommand[] {
  return (items ?? []).flatMap((item): WaitingCommand[] => {
    const action = mainAction(item);
    if (item.kind === "approval" && item.allowOnce === false && item.requestId && item.where?.threadId === threadId) {
      return [{ itemId: item.id, threadId, requestId: item.requestId, botId: item.botId, text: item.text ?? "", notOnce: true }];
    }
    if (action.kind !== "decide" || action.threadId !== threadId) return [];
    return [{ itemId: item.id, threadId: action.threadId, requestId: action.requestId, ...(item.botId ? { botId: item.botId } : {}), text: item.text ?? "" }];
  }).reverse();
}

export function useWaitingCommands(threadId: string) {
  const { dispatch } = useStoreActions();
  const items = useNeedsYou();
  const waiting = useMemo(() => waitingCommands(threadId, items), [threadId, items]);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  const decide = (row: WaitingCommand, behavior: "allow" | "deny") => {
    setError("");
    setBusy((current) => new Set(current).add(row.itemId));
    dispatch({
      type: "decideRequest",
      threadId: row.threadId,
      requestId: row.requestId,
      behavior,
      message: behavior === "deny" ? "Denied by the user." : undefined,
      onError: (message) => {
        setBusy((current) => { const next = new Set(current); next.delete(row.itemId); return next; });
        setError(message);
      },
    });
  };
  return { waiting, busy, error, decide };
}
