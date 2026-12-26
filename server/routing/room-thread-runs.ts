// Delegated runs started from a room task thread (phase 1b, 1b-07;
// architecture plan 1d: the work runs in the worker's private thread, linked
// to the task thread, which shows its status and result card, never the
// transcript).
//
// Rules:
// - Only the room's lead (a member bound to the lead role) delegates from a
//   room, and only from an open thread that is not the overview: a task,
//   decision or question thread. Anything else is refused with a message
//   that names task threads.
// - The run is linked to the thread (`room_thread_runs`, migration 0012).
//   A run a recovery replaces (P1-16) keeps its root run, so its result card
//   still lands in the thread.
// - The thread gets one start line when the run is queued and one result
//   card when it ends. The card carries the worker's short result as
//   submit_result gave it, the requested and actual model and the blockers.
//   A run that waited for its account's quota reset gets one resume line,
//   not a second start line.
// - When the card is posted, the room's lead resumes once in the thread and
//   reads the card's report, as a lead in a one-to-one conversation resumes
//   with its result. A handoff dropped because the lead's own turn did not
//   finish (the owner's Stop, or a failure) wakes no one, as in a
//   one-to-one conversation.
import type { CheckState } from "../../shared/check-state.ts";
import type { DatabaseSync } from "node:sqlite";

import type { RoomRunCard } from "../../shared/routing.ts";
import type { DelegatedResult } from "./delegate.ts";
import { askedFor, reportedBy } from "./own-choice.ts";
import type { PoolStore } from "./pool.ts";
import { roomThreadWritable, type RoomInfo, type RoomThreads } from "./room-threads.ts";
import type { Run } from "./runs.ts";

export interface RoomThreadRuns {
  /** The run was delegated from this room thread. */
  link(threadId: string, runId: string): void;
  /** The room thread the run, or the run it continues (its root), was
   * delegated from; null for a run from a one-to-one conversation. */
  threadOf(run: Pick<Run, "id" | "rootRunId">): string | null;
  /** The thread was deleted from its room. */
  forget(threadId: string): void;
}

export function createRoomThreadRuns(db: DatabaseSync, now: () => number = Date.now): RoomThreadRuns {
  const threadOfRun = (runId: string): string | null =>
    (db.prepare("SELECT thread_id FROM room_thread_runs WHERE run_id = ?").get(runId) as { thread_id: string } | undefined)?.thread_id ?? null;
  return {
    link(threadId, runId) {
      db.prepare("INSERT INTO room_thread_runs (run_id, thread_id, linked_at) VALUES (?, ?, ?)").run(runId, threadId, now());
    },
    threadOf(run) {
      return threadOfRun(run.id) ?? (run.rootRunId === run.id ? null : threadOfRun(run.rootRunId));
    },
    forget(threadId) {
      db.prepare("DELETE FROM room_thread_runs WHERE thread_id = ?").run(threadId);
    },
  };
}

// ── Who may delegate from a room ───────────────────────────────────────

export interface DelegateSourceInput {
  /** The caller's source conversation is a group (a room or a bot-to-bot channel). */
  group: boolean;
  /** Room thread records while features.taskThreads is on; null otherwise. */
  records: RoomThreads | null;
  /** The room holding the source thread; null for a bot-to-bot channel. */
  room: RoomInfo | null;
  /** The bots bound to the lead role. Throws when the roles cannot be read. */
  leadBots(): readonly string[];
  botId: string;
  threadId: string;
}

/** Where a delegated run reports: its lead's one-to-one conversation
 * (`roomThreadId` null), or the room task thread it is linked to. */
export type DelegateSource = { ok: true; roomThreadId: string | null } | { ok: false; error: string };

export function checkDelegateSource(input: DelegateSourceInput): DelegateSource {
  if (!input.group) return { ok: true, roomThreadId: null };
  if (!input.records) {
    return { ok: false, error: "delegate from a room works only in a task thread, and task threads are off (features.taskThreads). Delegate from a one-to-one conversation." };
  }
  if (!input.room) {
    return { ok: false, error: "delegate works from a one-to-one conversation or from a room's task thread, not from a bot-to-bot channel." };
  }
  if (!input.room.memberIds.includes(input.botId) || !input.leadBots().includes(input.botId)) {
    return { ok: false, error: "Only the room's lead (a member bound to the lead role) can delegate from a room, and only from a task thread. Use coordinate_bots to ask the lead." };
  }
  const record = input.records.get(input.threadId);
  if (!record || record.kind === "overview") {
    return { ok: false, error: "delegate from a room works only in a task thread, not in the room's overview thread. Open a task thread with create_room_thread and delegate from there." };
  }
  const writable = roomThreadWritable(input.records, { threadId: input.threadId, title: input.room.tasks.find((task) => task.threadId === input.threadId)?.title });
  if (!writable.ok) return { ok: false, error: writable.error };
  return { ok: true, roomThreadId: input.threadId };
}

// ── What the thread shows ──────────────────────────────────────────────

/** The one line the thread gets when the run is queued; it links the run's thread. */
export function startLine(workerName: string, runId: string): string {
  return `${workerName} took run ${runId} on its own thread`;
}

/** The line the thread gets when a run that waited for its account's quota
 * reset is handed to its worker again. */
export function resumeLine(workerName: string, runId: string): string {
  return `${workerName} resumed run ${runId} after its account's quota reset`;
}

const ENDED = new Set<RoomRunCard["runStatus"]>(["succeeded", "failed", "cancelled", "interrupted"]);

/** The result card of a run that ended. `state`: how its work was checked. `report` is what the lead reads,
 * as the harness wrote it (delegate.ts leadReport, or a failure's account);
 * `endReason` is the reason of the run's last transition. `isOwnChoice`: which
 * names are a program's own choice, shown by the model that ran. */
export function runCardOf(run: Run, report: string, endReason: string | null, state: CheckState | null = null, isOwnChoice: PoolStore["isOwnChoice"] = () => false): RoomRunCard {
  if (!ENDED.has(run.status as RoomRunCard["runStatus"])) throw new Error(`Run ${run.id} has not ended (${run.status}).`);
  const result = run.result as DelegatedResult | null;
  const { frozen: _frozen, ...requested } = askedFor(run.requested, reportedBy(run), isOwnChoice);
  return {
    runId: run.id,
    runStatus: run.status as RoomRunCard["runStatus"],
    outcome: result?.status ?? null,
    failureClass: run.failureClass,
    summary: result?.summary ?? "",
    truncated: result?.truncated === true,
    requested,
    actualModel: run.actualModel,
    blockers: result ? [...result.openQuestions] : run.status !== "succeeded" && endReason ? [endReason] : [],
    ...(state ? { checkState: state } : {}),
    report,
  };
}

/** The line a room task thread gets when its lead is not woken with a run's
 * result (1b-07): why, in the owner's words. */
export const leadNotResumedLine = (why: string) => `The lead was not resumed with the result: ${why}`;

/** What a settled run's result card does to the room's lead: nothing (the
 * thread is closed, so the card is its last word), a line saying why the
 * lead is not woken, or a wake of that lead. `budget` is asked last, and
 * only when a lead is found, so a refused wake spends none. */
export type RoomLeadWakePlan = { kind: "none" } | { kind: "not_resumed"; line: string } | { kind: "wake"; leadId: string };

export function planRoomLeadWake(input: {
  threadOpen: () => boolean;
  leadIds: () => readonly string[];
  members: readonly ({ id: string; hidden?: boolean } | null | undefined)[];
  budget: () => boolean;
}): RoomLeadWakePlan {
  let leadId: string | undefined;
  try {
    if (!input.threadOpen()) return { kind: "none" };
    const leads = input.leadIds();
    leadId = input.members.find((bot) => bot && !bot.hidden && leads.includes(bot.id))?.id;
  } catch (error) {
    return { kind: "not_resumed", line: leadNotResumedLine(error instanceof Error ? error.message : String(error)) };
  }
  if (!leadId) return { kind: "not_resumed", line: leadNotResumedLine("no active member of this room is bound to the lead role") };
  if (!input.budget()) return { kind: "not_resumed", line: leadNotResumedLine("the delegation follow-up limit was reached; review the runs before delegating again") };
  return { kind: "wake", leadId };
}
