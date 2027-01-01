// Speaker context for room task threads (phase 1b, 1b-06; phase-1b-slices
// D4, section 3 facts 5 and 6).
//
// Rules:
// - An `overview` thread (or any thread with no record, or every thread
//   while features.taskThreads is off) keeps today's context: the last
//   GROUP_CONTEXT_MESSAGES room lines, built by serializeRoomContext in
//   runtime.ts. Nothing here changes it.
// - A task, decision or question thread gets, in this order: its card, the
//   thread's decided outcomes, then a window of its latest lines. The window
//   is the last TASK_THREAD_WINDOW text messages and every other room line
//   (turn digests, teammate results, run cards) from the first of them on.
// - The window always reaches back to the first line of the current queued
//   burst, however long the burst is: the drain runs a whole burst as one
//   turn (admission.ts DRAIN_COALESCE_MAX_ITEMS), so a line it swallowed and
//   the speaker never read would be lost.
// - When lines are left out, one note says how many, and that session_search
//   and session_read reach them when the speaker has them.
// - Skills and playbooks for such a thread are chosen from the card and the
//   latest message only, so the stable half of the system prompt stays
//   byte-identical across turns while the card and the triggers stay the
//   same (fact 6).
// - A thread whose record cannot be read is not guessed at: the caller fails
//   the turn visibly instead of sending the overview window.
//
// Each note this module writes opens with words escapeNotes defuses in
// model-written text (server/peer-provenance.ts), so no line can pose as it.
//
// Every line is rendered by the caller's renderer, the same one
// serializeRoomContext uses, so escaping, post provenance, teammate results,
// run cards and digests read the same in both. This module stays pure; step
// 10's context assembler can replace the body of `taskThreadContext`.
import { sinceTurnBefore } from "../context-rebuild.ts";
import type { RoomThreadKind, TaskCard } from "../../shared/routing.ts";
import type { WireMessage as Message } from "../../shared/wire.ts";
import { escapeNotes } from "../peer-provenance.ts";
import type { RoomThreadRecord, RoomThreads } from "./room-threads.ts";

/** Text messages a task-thread speaker reads before older ones are left out
 * (phase-1b-slices section 8, default 2). */
export const TASK_THREAD_WINDOW = 8;

/** One decided outcome of a discussion in a thread (D7). */
export interface DecidedOutcome {
  /** When the lead closed the discussion as decided, epoch ms. */
  decidedAt: number;
  /** The decision as the lead wrote it. */
  decision: string;
}

/** Where a thread's decided outcomes come from: the runtime passes the
 * `room_discussions` store (discussions.ts threadDecisionsFrom). A read that
 * fails throws, and the turn fails visibly. */
export interface ThreadDecisions {
  decided(threadId: string): DecidedOutcome[];
}

/** No decisions at all, for tests and callers without a discussion store. */
export const NO_THREAD_DECISIONS: ThreadDecisions = { decided: () => [] };

/** What context a room turn gets. */
export type RoomContextPlan =
  | { kind: "overview" }
  | { kind: "focused"; record: RoomThreadRecord & { kind: Exclude<RoomThreadKind, "overview"> }; decisions: DecidedOutcome[] }
  | { kind: "unreadable"; reason: string };

/** Decide the context of a room turn in `threadId`. `records` is null while
 * features.taskThreads or the routing spine is off: every thread is then an
 * overview, as before 1b. */
export function roomContextPlan(records: RoomThreads | null, decisions: ThreadDecisions, threadId: string): RoomContextPlan {
  if (!records) return { kind: "overview" };
  let record: RoomThreadRecord | null;
  try {
    record = records.get(threadId);
  } catch (error) {
    return { kind: "unreadable", reason: `its thread record could not be read (${errorText(error)})` };
  }
  if (!record || record.kind === "overview") return { kind: "overview" };
  try {
    return { kind: "focused", record: record as RoomThreadRecord & { kind: Exclude<RoomThreadKind, "overview"> }, decisions: decisions.decided(threadId) };
  } catch (error) {
    return { kind: "unreadable", reason: `its decisions could not be read (${errorText(error)})` };
  }
}

/** A result line that brings a teammate's report into this conversation. One
 * that only settles a row in the room the work ran in brings nothing. */
export function bringsTeammateReport(message: Pick<Message, "roomRequest">): boolean {
  return message.roomRequest?.phase === "result" && !message.roomRequest.rowOnly;
}

/** The room lines a speaker can read: the filter serializeRoomContext and
 * the task-thread window share. */
export function isRoomContextLine(message: Message): boolean {
  return (message.kind === "text" && Boolean(message.text))
    || (message.kind === "digest" && Boolean(message.digest))
    || bringsTeammateReport(message)
    || Boolean(message.runCard);
}

/** The reports on work that `readerBotId` asked for which its turn is the first
 * to work with (context-rebuild.ts sinceTurnBefore): no window leaves these out. */
export function freshRoomReports(messages: readonly Message[], readerBotId: string, askedBy: (message: Message) => string | undefined): ReadonlySet<string> {
  const reports = (message: Message) => Boolean(message.runCard) || bringsTeammateReport(message);
  const own = (message: Message) => message.role === "bot" && message.from?.botId === readerBotId && !message.roomRequest && !message.runCard;
  return new Set(sinceTurnBefore(messages, own).filter((message) => reports(message) && askedBy(message) === readerBotId).map((message) => message.id));
}

const isText = (message: Message) => message.kind === "text" && Boolean(message.text);

/** Where the window starts in `lines` (already filtered by
 * isRoomContextLine): at the TASK_THREAD_WINDOW-th text message from the
 * end, or earlier to take in the whole current burst. */
export function windowStart(lines: readonly Message[], burstQueueIds: ReadonlySet<string>, window = TASK_THREAD_WINDOW): number {
  let start = lines.length;
  let texts = 0;
  for (let index = lines.length - 1; index >= 0 && texts < window; index--) {
    if (isText(lines[index]!)) {
      texts++;
      start = index;
    }
  }
  // Fewer text messages than the window: nothing is left out.
  if (texts < window) start = 0;
  const firstBurst = burstQueueIds.size ? lines.findIndex((line) => line.queueId !== undefined && burstQueueIds.has(line.queueId)) : -1;
  return firstBurst >= 0 && firstBurst < start ? firstBurst : start;
}

const KIND_WORDS: Record<Exclude<RoomThreadKind, "overview">, string> = {
  task: "task thread",
  decision: "decision thread",
  question: "question thread",
};

function cardBlock(kind: Exclude<RoomThreadKind, "overview">, card: TaskCard | null, version: number): string {
  if (!card) return `[Thread card: none yet for this room ${KIND_WORDS[kind]}.]`;
  const body = JSON.stringify({
    brief: escapeNotes(card.brief),
    done_check: escapeNotes(card.doneCheck),
    open_questions: card.openQuestions.map(escapeNotes),
  });
  return `[Thread card, version ${version}, of this room ${KIND_WORDS[kind]}: what the work is and when it is done. The lead keeps it current.]\n${body}`;
}

function decisionsBlock(decisions: readonly DecidedOutcome[]): string {
  if (!decisions.length) return "";
  const body = JSON.stringify(decisions.map((outcome) => ({ decided_at: new Date(outcome.decidedAt).toISOString(), decision: escapeNotes(outcome.decision) })));
  return `[Thread decisions so far, oldest first:]\n${body}`;
}

function hiddenNote(hidden: number, recallMounted: boolean): string {
  if (hidden === 0) return "";
  return `[Earlier thread messages not shown here: ${hidden}.${recallMounted ? " session_search and session_read reach them." : ""}]`;
}

/** The skill and playbook trigger text of a focused thread: its card and
 * its latest message, never the whole window. */
export function focusedSkillInput(card: TaskCard | null, lines: readonly Message[]): string {
  const latest = [...lines].reverse().find(isText)?.text ?? "";
  return [card?.brief, card?.doneCheck, ...(card?.openQuestions ?? []), latest].filter(Boolean).join("\n");
}

export interface TaskThreadContextInput {
  plan: Extract<RoomContextPlan, { kind: "focused" }>;
  /** Every message of the thread, oldest first. */
  messages: readonly Message[];
  /** The queue ids of the burst this turn runs (empty for none). */
  burstQueueIds: ReadonlySet<string>;
  /** Renders one room line exactly as serializeRoomContext does. */
  render(message: Message): string;
  /** Whether session_search and session_read are mounted for the speaker. */
  recallMounted: boolean;
  /** Reports shown wherever they stand (freshRoomReports). */
  fresh?: ReadonlySet<string>;
}

/** The context text of a turn in a focused thread, and its skill input. */
export function taskThreadContext(input: TaskThreadContextInput): { text: string; skillInput: string } {
  const lines = input.messages.filter(isRoomContextLine);
  const start = windowStart(lines, input.burstQueueIds);
  const hidden = lines.slice(0, start).filter(isText).length;
  const shown = lines.filter((line, index) => index >= start || input.fresh?.has(line.id));
  const { record, decisions } = input.plan;
  const text = [
    cardBlock(record.kind, record.card, record.cardVersion),
    decisionsBlock(decisions),
    hiddenNote(hidden, input.recallMounted),
    shown.map(input.render).join("\n"),
  ].filter(Boolean).join("\n\n");
  return { text, skillInput: focusedSkillInput(record.card, lines) };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
