// The discussion budget in room task, decision and question threads (phase
// 1b, 1b-05; phase-1b-slices D7, Q99).
//
// Rules:
// - A lead's ask into a thread that is not an overview opens a discussion
//   when the thread has none open (or waiting for the owner). A thread holds
//   at most one such discussion.
// - A round is one accepted ask (1 to 4 bots). It counts once at least one
//   asked bot ran (room_asks roundsRun). The owner's @mentions are not asks,
//   so they never count.
// - The budget is 3 rounds. An ask is refused once the rounds that ran, plus
//   the asks still out that may yet run, reach the budget, so a lead cannot
//   outrun the ceiling by asking several times before any bot starts. An ask
//   whose bots all failed to start frees its round again.
// - When the round that spends the budget settles, the lead's resume turn
//   reads BUDGET_SPENT_LINE (runtime's room handoff hook).
// - close_discussion ends it: `decided` posts the lead's decision as its
//   message and stores it; `ask_owner` posts the question, notifies the
//   owner and waits for them. The owner's next message in the thread goes to
//   the lead (1b-04, D6). A new ask after `decided` opens a fresh discussion.
// - The owner's grant adds 3 rounds and posts one activity line.
//
// decisionsOf is the reader for decisions a thread holds (1b-06 speaker
// context, build step 5's import).
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { DISCUSSION_ROUNDS, TASK_CARD_LIMITS, type DiscussionMark, type DiscussionOutcome, type RoomDiscussionState } from "../../shared/routing.ts";
import type { RoomAsks } from "./room-asks.ts";
import type { ThreadDecisions } from "./room-context.ts";
import { OWNER_ACTOR, requireWritableThread, RoomThreadError, type RoomInfo, type RoomThreadHost, type RoomThreads } from "./room-threads.ts";
import { inTransaction } from "./transaction.ts";

/** Rounds a discussion starts with. */
export const DISCUSSION_BUDGET = DISCUSSION_ROUNDS.budget;
/** Rounds the owner's grant adds. */
export const DISCUSSION_GRANT = DISCUSSION_ROUNDS.grant;
/** The line the lead reads when the budget is spent, and the refusal of
 * an ask past it. */
export const BUDGET_SPENT_LINE = "Discussion budget spent: decide with close_discussion, or ask the owner.";

export type DiscussionStatus = "open" | "waiting_owner" | "decided";

export interface Discussion {
  id: string;
  threadId: string;
  openedAt: number;
  budget: number;
  /** Rounds that ran, read live from room_asks. */
  roundsUsed: number;
  status: DiscussionStatus;
  /** The decision, or the question to the owner while `waiting_owner`. */
  outcomeText: string | null;
  outcomeBy: string | null;
  outcomeAt: number | null;
  outcomeMessageId: string | null;
}

/** One decision a thread holds, oldest first in decisionsOf. */
export interface ThreadDecision {
  discussionId: string;
  text: string;
  /** The lead bot that decided. */
  by: string;
  at: number;
  messageId: string | null;
}

export interface RoomDiscussions {
  /** The thread's discussion that is open or waits for the owner. */
  current(threadId: string): Discussion | null;
  /** Why a new ask into the thread is refused, or null when it may go.
   * `live` says whether an ask's room handoff node is still out. */
  askRefusal(threadId: string, live: (nodeId: string) => boolean): string | null;
  /** An ask was accepted: opens a discussion when none is open, and turns
   * one waiting for the owner back to open. */
  noteAsk(threadId: string): Discussion;
  /** Ends the thread's discussion (opening one first when none is open). */
  close(threadId: string, outcome: DiscussionOutcome, text: string, by: string, messageId: string): Discussion;
  /** Opens a discussion when none is open, for an outcome with no ask. */
  ensure(threadId: string): Discussion;
  /** Adds rounds to the thread's discussion. */
  grant(threadId: string, rounds: number): Discussion;
  /** The thread's decisions, oldest first. */
  decisions(threadId: string): ThreadDecision[];
  /** Every discussion whose lead asked the owner, across rooms (needs-you). */
  waitingOwner(): Discussion[];
  /** The thread was deleted from its room. */
  forget(threadId: string): void;
}

interface Row {
  id: string;
  thread_id: string;
  opened_at: number;
  budget: number;
  rounds_used: number;
  status: DiscussionStatus;
  outcome_text: string | null;
  outcome_by: string | null;
  outcome_at: number | null;
  outcome_message_id: string | null;
}

export function createRoomDiscussions(db: DatabaseSync, asks: Pick<RoomAsks, "roundsRun" | "asksSince">, now: () => number = Date.now): RoomDiscussions {
  const discussionOf = (row: Row): Discussion => ({
    id: row.id,
    threadId: row.thread_id,
    openedAt: Number(row.opened_at),
    budget: Number(row.budget),
    roundsUsed: row.status === "decided" ? Number(row.rounds_used) : asks.roundsRun(row.thread_id, Number(row.opened_at)),
    status: row.status,
    outcomeText: row.outcome_text,
    outcomeBy: row.outcome_by,
    outcomeAt: row.outcome_at === null ? null : Number(row.outcome_at),
    outcomeMessageId: row.outcome_message_id,
  });
  const liveRow = (threadId: string) =>
    db.prepare("SELECT * FROM room_discussions WHERE thread_id = ? AND status IN ('open', 'waiting_owner')").get(threadId) as Row | undefined;
  const current = (threadId: string): Discussion | null => {
    const row = liveRow(threadId);
    return row ? discussionOf(row) : null;
  };
  const must = (threadId: string): Discussion => {
    const discussion = current(threadId);
    if (!discussion) throw new Error(`thread ${threadId} has no open discussion after writing it`);
    return discussion;
  };
  const ensure = (threadId: string): Discussion => inTransaction(db, () => {
    const live = current(threadId);
    if (live) return live;
    db.prepare("INSERT INTO room_discussions (id, thread_id, opened_at, budget, rounds_used, status) VALUES (?, ?, ?, ?, 0, 'open')")
      .run(randomUUID(), threadId, now(), DISCUSSION_BUDGET);
    return must(threadId);
  });
  return {
    current,
    askRefusal(threadId, live) {
      const discussion = current(threadId);
      if (!discussion) return null;
      const spent = asks.asksSince(threadId, discussion.openedAt).filter((round) => round.ran || round.nodeIds.some(live)).length;
      return spent >= discussion.budget ? BUDGET_SPENT_LINE : null;
    },
    noteAsk(threadId) {
      return inTransaction(db, () => {
        const discussion = ensure(threadId);
        db.prepare("UPDATE room_discussions SET status = 'open', rounds_used = ? WHERE id = ?").run(discussion.roundsUsed, discussion.id);
        return must(threadId);
      });
    },
    ensure,
    close(threadId, outcome, text, by, messageId) {
      return inTransaction(db, () => {
        const discussion = ensure(threadId);
        db.prepare(`UPDATE room_discussions SET status = ?, rounds_used = ?, outcome_text = ?, outcome_by = ?, outcome_at = ?, outcome_message_id = ? WHERE id = ?`)
          .run(outcome === "decided" ? "decided" : "waiting_owner", discussion.roundsUsed, text, by, now(), messageId, discussion.id);
        const row = db.prepare("SELECT * FROM room_discussions WHERE id = ?").get(discussion.id) as unknown as Row;
        return discussionOf(row);
      });
    },
    grant(threadId, rounds) {
      return inTransaction(db, () => {
        const discussion = current(threadId);
        if (!discussion) throw new RoomThreadError(409, "This thread has no open discussion to grant rounds to. The lead's next ask opens one with a fresh budget.");
        db.prepare("UPDATE room_discussions SET budget = budget + ?, rounds_used = ?, status = 'open' WHERE id = ?").run(rounds, discussion.roundsUsed, discussion.id);
        return must(threadId);
      });
    },
    decisions(threadId) {
      const rows = db.prepare("SELECT * FROM room_discussions WHERE thread_id = ? AND status = 'decided' ORDER BY outcome_at, id").all(threadId) as unknown as Row[];
      return rows.map((row) => ({ discussionId: row.id, text: row.outcome_text!, by: row.outcome_by!, at: Number(row.outcome_at), messageId: row.outcome_message_id }));
    },
    waitingOwner() {
      const rows = db.prepare("SELECT * FROM room_discussions WHERE status = 'waiting_owner' ORDER BY outcome_at, id").all() as unknown as Row[];
      return rows.map(discussionOf);
    },
    forget(threadId) {
      db.prepare("DELETE FROM room_discussions WHERE thread_id = ?").run(threadId);
    },
  };
}

/** The reader for a thread's decisions (1b-06 speaker context): an empty
 * list while the store is off. Throws when hattera.db cannot be read. */
export function decisionsOf(discussions: RoomDiscussions | null, threadId: string): ThreadDecision[] {
  return discussions ? discussions.decisions(threadId) : [];
}

/** The speaker context's view of a thread's decisions (1b-06 reads it through
 * ThreadDecisions): the stored outcomes, oldest first. `store` is read on
 * every call, so a store that goes off gives an empty list and a store that
 * fails throws, which fails the room turn visibly. */
export function threadDecisionsFrom(store: () => RoomDiscussions | null): ThreadDecisions {
  return {
    decided: (threadId) => decisionsOf(store(), threadId).map((d) => ({ decidedAt: d.at, decision: d.text })),
  };
}

/** The wire state of a discussion the owner sees. */
export function discussionState(discussion: Discussion | null): RoomDiscussionState | undefined {
  if (!discussion || discussion.status === "decided") return undefined;
  return { discussionId: discussion.id, status: discussion.status, roundsUsed: discussion.roundsUsed, budget: discussion.budget };
}

// ── Flows: the lead's close_discussion and the owner's grant ─────────

/** What the flows need from the server beyond the thread host. */
export interface DiscussionHost {
  /** The store while features.taskThreads is on and the spine runs. */
  discussions(): RoomDiscussions | null;
  /** Posts the lead's decision or question in the thread as its own
   * message, with the mark; returns the message id. */
  postOutcome(threadId: string, botId: string, text: string, mark: DiscussionMark): string;
  /** Tells the owner the lead asks them something in the thread. */
  notifyOwner(groupId: string, threadId: string, botId: string, text: string): void;
}

const OUTCOMES: readonly DiscussionOutcome[] = ["decided", "ask_owner"];

export function parseOutcome(value: unknown): DiscussionOutcome {
  if (typeof value === "string" && (OUTCOMES as readonly string[]).includes(value)) return value as DiscussionOutcome;
  throw new RoomThreadError(400, `outcome must be one of ${OUTCOMES.join(", ")}.`, "outcome");
}

export function checkOutcomeText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new RoomThreadError(400, "text is required: the decision, or the question for the owner.", "text");
  if (text.length > TASK_CARD_LIMITS.discussionOutcome) {
    throw new RoomThreadError(400, `text must be at most ${TASK_CARD_LIMITS.discussionOutcome.toLocaleString("en-US")} characters.`, "text");
  }
  return text;
}

/** The discussion flows act on an open thread that is not an overview.
 * `by` is OWNER_ACTOR or a bot id: a closed thread refuses both
 * (requireWritableThread). */
function workThread(records: RoomThreads, room: RoomInfo, threadId: string, what: string, by: string): void {
  const task = room.tasks.find((candidate) => candidate.threadId === threadId);
  if (!task) throw new RoomThreadError(404, `There is no thread ${threadId} in this room.`);
  const record = records.get(threadId);
  if (!record || record.kind === "overview") throw new RoomThreadError(409, `${what} applies to a task, decision or question thread, not an overview.`);
  requireWritableThread(records, task, by);
}

function storeOf(host: DiscussionHost): RoomDiscussions {
  const discussions = host.discussions();
  if (!discussions) throw new RoomThreadError(409, "Discussions need features.taskThreads with the routing spine; they are off.");
  return discussions;
}

/** close_discussion: posts the lead's decision or question as its message,
 * then stores the outcome. A store that fails after the post says so in the
 * thread and to the lead. */
export function closeDiscussion(threads: RoomThreadHost, host: DiscussionHost, records: RoomThreads, room: RoomInfo, threadId: string,
  outcome: DiscussionOutcome, text: string, by: string): Discussion {
  workThread(records, room, threadId, "close_discussion", by);
  const discussions = storeOf(host);
  const opened = discussions.ensure(threadId);
  const messageId = host.postOutcome(threadId, by, text, { discussionId: opened.id, outcome });
  let closed: Discussion;
  try {
    closed = discussions.close(threadId, outcome, text, by, messageId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    threads.postActivity(threadId, `The ${outcome === "decided" ? "decision" : "question"} above could not be stored: ${reason}`, by);
    threads.changed(room.id);
    throw new Error(`The message was posted, but the outcome could not be stored: ${reason}`);
  }
  if (outcome === "ask_owner") host.notifyOwner(room.id, threadId, by, text);
  threads.changed(room.id);
  return closed;
}

/** The owner's grant: 3 more rounds and one activity line. */
export function grantRounds(threads: RoomThreadHost, host: DiscussionHost, records: RoomThreads, room: RoomInfo, threadId: string): Discussion {
  workThread(records, room, threadId, "A grant of rounds", OWNER_ACTOR);
  const granted = storeOf(host).grant(threadId, DISCUSSION_GRANT);
  threads.postActivity(threadId, `Owner granted ${DISCUSSION_GRANT} more discussion rounds (${granted.roundsUsed} of ${granted.budget} used)`, OWNER_ACTOR);
  threads.changed(room.id);
  return granted;
}
