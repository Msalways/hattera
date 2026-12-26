// What engines reported for direct chats. A chat has no run; its turns are
// booked in the usage ledger with the model the engine reported, so that is
// where it is read from, once at the start, and noted again with each turn
// that is booked. Kept: the last report of each name in each conversation.
import type { UsageRow } from "../usage-ledger.ts";

/** One engine's word on what a name ran as. */
export interface Report {
  instanceId: string;
  /** The name that was asked for. */
  asked: string;
  model: string;
  at: number;
  botId: string | null;
  threadId: string | null;
}

export interface ChatReports {
  note(row: ChatRow): void;
  all(): readonly Report[];
}
type ChatRow = Pick<UsageRow, "at" | "botId" | "threadId" | "instanceId" | "model" | "runId" | "actualModel" | "actualSource">;

export function createChatReports(history: () => readonly ChatRow[]): ChatReports {
  let last: Map<string, Report> | null = null;
  const add = (into: Map<string, Report>, row: ChatRow) => {
    if (row.runId || row.actualSource !== "engine_reported" || !row.actualModel) return;
    const at = Date.parse(row.at);
    const key = JSON.stringify([row.instanceId, row.model, row.botId, row.threadId]);
    if (Number.isFinite(at) && at >= (into.get(key)?.at ?? 0)) into.set(key, { instanceId: row.instanceId, asked: row.model, model: row.actualModel, at, botId: row.botId, threadId: row.threadId });
  };
  const read = () => {
    if (last) return last;
    last = new Map();
    for (const row of history()) add(last, row);
    return last;
  };
  return { note: (row) => add(read(), row), all: () => [...read().values()] };
}
