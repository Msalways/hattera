// Room thread records (phase 1b, 1b-01; phase-1b-slices D1): what each room
// thread is for, whether it is open, and its task card.
//
// Rules:
// - A thread stays a GroupTask in groups.json with its messages in
//   messages.db. hattera.db keeps one `room_threads` row per thread that has
//   something to say beyond the default, and never a title or a message.
// - A thread with no row is an open `overview` thread. Nothing is
//   backfilled, so reading a room writes nothing.
// - A `task` thread has a card with a brief and a done check. `decision` and
//   `question` threads may have a card (with a brief). An `overview` thread
//   has none.
// - Every read is against the room's current threads: a row whose thread is
//   gone from the room is never shown or counted.
// - A card edit bumps `card_version`. Closing is refused while the thread
//   has a live run; work handed out in it that has not started is cancelled
//   when it closes, and each requester is told why.
// - A closed thread is read-only for bots (plan open point 8): every bot
//   path that writes to a room thread or starts work in it asks
//   roomThreadWritable first. The owner reopens it; until then the owner's
//   own messages and card edits are refused with "reopen it first".
//
// The flows below (create, edit, close, reopen) are shared by the owner's
// routes (server/routes/routing-room-threads.ts) and the lead's tools
// (room-thread-internal.ts). Who may call them is the caller's check.
import type { DatabaseSync } from "node:sqlite";

import {
  ROOM_THREAD_KINDS,
  TASK_CARD_LIMITS,
  type RoomDiscussionState,
  type RoomThreadKind,
  type RoomThreadStatus,
  type RoomThreadView,
  type RoomThreadWireFields,
  type TaskCard,
} from "../../shared/routing.ts";
import { inTransaction } from "./transaction.ts";

/** Who created, edited or closed a thread: the owner, or a bot id. */
export const OWNER_ACTOR = "owner";
const TITLE_MAX = 80;

export class RoomThreadError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 429 | 503;
  /** The request field the refusal is about, when there is one. */
  readonly field?: string;
  constructor(status: 400 | 403 | 404 | 409 | 429 | 503, message: string, field?: string) {
    super(message);
    this.name = "RoomThreadError";
    this.status = status;
    if (field) this.field = field;
  }
}

/** A stored row. */
export interface RoomThreadRecord {
  threadId: string;
  groupId: string;
  kind: RoomThreadKind;
  status: RoomThreadStatus;
  card: TaskCard | null;
  cardVersion: number;
  sliceId: string | null;
  createdBy: string;
  createdAt: number;
  closedAt: number | null;
  closedBy: string | null;
  closeNote: string | null;
}

export interface RoomThreads {
  get(threadId: string): RoomThreadRecord | null;
  /** Every row of the room, whatever its thread's state in groups.json. */
  forRoom(groupId: string): RoomThreadRecord[];
  insert(row: { threadId: string; groupId: string; kind: RoomThreadKind; card: TaskCard | null; createdBy: string }): RoomThreadRecord;
  /** Replaces the card and bumps its version. */
  setCard(threadId: string, card: TaskCard): RoomThreadRecord;
  /** Closes the thread; a thread with no row gets an `overview` row. */
  close(threadId: string, groupId: string, by: string, note: string | null): RoomThreadRecord;
  reopen(threadId: string): RoomThreadRecord;
  /** The thread was deleted from its room. */
  forget(threadId: string): void;
}

interface Row {
  thread_id: string;
  group_id: string;
  kind: RoomThreadKind;
  status: RoomThreadStatus;
  card_json: string | null;
  card_version: number;
  slice_id: string | null;
  created_by: string;
  created_at: number;
  closed_at: number | null;
  closed_by: string | null;
  close_note: string | null;
}

interface StoredCard {
  brief: string;
  done_check: string;
  open_questions: string[];
}

const toStored = (card: TaskCard): StoredCard => ({ brief: card.brief, done_check: card.doneCheck, open_questions: card.openQuestions });
const fromStored = (json: string): TaskCard => {
  const stored = JSON.parse(json) as StoredCard;
  return { brief: stored.brief, doneCheck: stored.done_check, openQuestions: stored.open_questions };
};

function recordOf(row: Row): RoomThreadRecord {
  return {
    threadId: row.thread_id,
    groupId: row.group_id,
    kind: row.kind,
    status: row.status,
    card: row.card_json === null ? null : fromStored(row.card_json),
    cardVersion: Number(row.card_version),
    sliceId: row.slice_id,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    closedAt: row.closed_at === null ? null : Number(row.closed_at),
    closedBy: row.closed_by,
    closeNote: row.close_note,
  };
}

export function createRoomThreads(db: DatabaseSync, now: () => number = Date.now): RoomThreads {
  const get = (threadId: string): RoomThreadRecord | null => {
    const row = db.prepare("SELECT * FROM room_threads WHERE thread_id = ?").get(threadId) as Row | undefined;
    return row ? recordOf(row) : null;
  };
  const must = (threadId: string): RoomThreadRecord => {
    const record = get(threadId);
    if (!record) throw new Error(`room thread ${threadId} has no record after writing it`);
    return record;
  };
  return {
    get,
    forRoom(groupId) {
      return (db.prepare("SELECT * FROM room_threads WHERE group_id = ? ORDER BY created_at, thread_id").all(groupId) as unknown as Row[]).map(recordOf);
    },
    insert(row) {
      db.prepare(`INSERT INTO room_threads (thread_id, group_id, kind, status, card_json, card_version, created_by, created_at)
        VALUES (?, ?, ?, 'open', ?, ?, ?, ?)`)
        .run(row.threadId, row.groupId, row.kind, row.card ? JSON.stringify(toStored(row.card)) : null, row.card ? 1 : 0, row.createdBy, now());
      return must(row.threadId);
    },
    setCard(threadId, card) {
      const changed = db.prepare("UPDATE room_threads SET card_json = ?, card_version = card_version + 1 WHERE thread_id = ?").run(JSON.stringify(toStored(card)), threadId);
      if (Number(changed.changes) !== 1) throw new Error(`room thread ${threadId} has no record to update`);
      return must(threadId);
    },
    close(threadId, groupId, by, note) {
      return inTransaction(db, () => {
        const at = now();
        if (!get(threadId)) {
          db.prepare(`INSERT INTO room_threads (thread_id, group_id, kind, status, card_json, card_version, created_by, created_at)
            VALUES (?, ?, 'overview', 'open', NULL, 0, ?, ?)`).run(threadId, groupId, by, at);
        }
        db.prepare("UPDATE room_threads SET status = 'closed', closed_at = ?, closed_by = ?, close_note = ? WHERE thread_id = ?").run(at, by, note, threadId);
        return must(threadId);
      });
    },
    reopen(threadId) {
      const changed = db.prepare("UPDATE room_threads SET status = 'open', closed_at = NULL, closed_by = NULL, close_note = NULL WHERE thread_id = ?").run(threadId);
      if (Number(changed.changes) !== 1) throw new Error(`room thread ${threadId} has no record to reopen`);
      return must(threadId);
    },
    forget(threadId) {
      db.prepare("DELETE FROM room_threads WHERE thread_id = ?").run(threadId);
    },
  };
}

// ── Pure checks ─────────────────────────────────────────────────────────

/** A card as a request sends it, before it is checked. */
export interface CardInput {
  brief?: unknown;
  doneCheck?: unknown;
  openQuestions?: unknown;
}

/** The names a refusal uses for each card field: the owner's API spells
 * them in camelCase, the lead's tools in snake_case. */
export interface CardFieldNames {
  card: string;
  brief: string;
  doneCheck: string;
  openQuestions: string;
  kind: string;
  title: string;
  note: string;
}

export const API_FIELDS: CardFieldNames = { card: "card", brief: "card.brief", doneCheck: "card.doneCheck", openQuestions: "card.openQuestions", kind: "kind", title: "title", note: "note" };
export const TOOL_FIELDS: CardFieldNames = { card: "card", brief: "card.brief", doneCheck: "card.done_check", openQuestions: "card.open_questions", kind: "kind", title: "title", note: "note" };

export function parseKind(value: unknown, names: CardFieldNames = API_FIELDS): RoomThreadKind {
  if (typeof value === "string" && (ROOM_THREAD_KINDS as readonly string[]).includes(value)) return value as RoomThreadKind;
  throw new RoomThreadError(400, `${names.kind} must be one of ${ROOM_THREAD_KINDS.join(", ")}.`, names.kind);
}

export function checkTitle(value: unknown, names: CardFieldNames = API_FIELDS): string {
  const title = typeof value === "string" ? value.trim() : "";
  if (!title) throw new RoomThreadError(400, `${names.title} is required: one short line.`, names.title);
  if (title.length > TITLE_MAX) throw new RoomThreadError(400, `${names.title} must be at most ${TITLE_MAX} characters.`, names.title);
  if (/[\r\n]/.test(title)) throw new RoomThreadError(400, `${names.title} must fit on one line.`, names.title);
  return title;
}

export function checkNote(value: unknown, names: CardFieldNames = API_FIELDS): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new RoomThreadError(400, `${names.note} must be text.`, names.note);
  const note = value.trim();
  if (note.length > TASK_CARD_LIMITS.closeNote) throw new RoomThreadError(400, `${names.note} must be at most ${TASK_CARD_LIMITS.closeNote} characters.`, names.note);
  return note || null;
}

function text(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new RoomThreadError(400, `${field} must be text.`, field);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new RoomThreadError(400, `${field} must be at most ${max.toLocaleString("en-US")} characters.`, field);
  return trimmed;
}

/** The card a thread of this kind may hold, checked: null when none is
 * given (refused for a `task` thread). A card needs a brief; a `task` card
 * also needs a done check; an `overview` thread takes no card. */
export function checkCard(kind: RoomThreadKind, input: CardInput | null | undefined, names: CardFieldNames = API_FIELDS): TaskCard | null {
  if (input === undefined || input === null) {
    if (kind === "task") throw new RoomThreadError(400, `A task thread needs a card with a brief and a done check (${names.card}).`, names.card);
    return null;
  }
  if (typeof input !== "object" || Array.isArray(input)) throw new RoomThreadError(400, `${names.card} must be an object.`, names.card);
  if (kind === "overview") throw new RoomThreadError(400, `An overview thread has no card; give the thread the kind task, decision or question.`, names.card);
  const brief = text(input.brief, names.brief, TASK_CARD_LIMITS.brief);
  const doneCheck = text(input.doneCheck, names.doneCheck, TASK_CARD_LIMITS.doneCheck);
  const raw = input.openQuestions ?? [];
  if (!Array.isArray(raw)) throw new RoomThreadError(400, `${names.openQuestions} must be a list of questions.`, names.openQuestions);
  if (raw.length > TASK_CARD_LIMITS.openQuestions) {
    throw new RoomThreadError(400, `${names.openQuestions} holds at most ${TASK_CARD_LIMITS.openQuestions} questions.`, names.openQuestions);
  }
  const openQuestions = raw.map((question) => text(question, names.openQuestions, TASK_CARD_LIMITS.openQuestion)).filter(Boolean);
  if (!brief) throw new RoomThreadError(400, `A card needs a brief (${names.brief}).`, names.brief);
  if (kind === "task" && !doneCheck) throw new RoomThreadError(400, `A task thread needs a done check (${names.doneCheck}).`, names.doneCheck);
  return { brief, doneCheck, openQuestions };
}

/** The defaults a thread with no row has. */
export const NO_RECORD: RoomThreadWireFields = { kind: "overview", status: "open", hasCard: false, cardVersion: 0 };

export function wireFieldsOf(record: RoomThreadRecord | null): RoomThreadWireFields {
  if (!record) return NO_RECORD;
  return { kind: record.kind, status: record.status, hasCard: record.card !== null, cardVersion: record.cardVersion };
}

export function viewOf(task: { threadId: string; title: string }, record: RoomThreadRecord | null): RoomThreadView {
  return {
    threadId: task.threadId,
    title: task.title,
    kind: record?.kind ?? "overview",
    status: record?.status ?? "open",
    card: record?.card ?? null,
    cardVersion: record?.cardVersion ?? 0,
    sliceId: record?.sliceId ?? null,
    createdBy: record?.createdBy ?? null,
    createdAt: record?.createdAt ?? null,
    closedAt: record?.closedAt ?? null,
    closedBy: record?.closedBy ?? null,
    closeNote: record?.closeNote ?? null,
    recorded: record !== null,
  };
}

/** publicGroupState's hook: each task with its kind, status and card state
 * while the records are on (`records` non-null). A store that cannot be read
 * leaves the tasks without them and says why in `error`, which the room's
 * wire state carries, so the failure is visible rather than read as
 * "every thread is an overview". `discussionOf` adds a thread's live
 * discussion (1b-05). */
export function withRoomThreadFields<T extends { threadId: string }>(records: RoomThreads | null, groupId: string, tasks: T[],
  discussionOf?: (threadId: string) => RoomDiscussionState | undefined): { tasks: Array<T & Partial<RoomThreadWireFields>>; error?: string } {
  if (!records) return { tasks };
  try {
    const rows = new Map(records.forRoom(groupId).map((record) => [record.threadId, record]));
    return { tasks: tasks.map((task) => {
      const fields = wireFieldsOf(rows.get(task.threadId) ?? null);
      const discussion = fields.kind !== "overview" ? discussionOf?.(task.threadId) : undefined;
      return { ...task, ...fields, ...(discussion ? { discussion } : {}) };
    }) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[routing-spine] could not read the thread records of room ${groupId}: ${reason}`);
    return { tasks, error: `Thread kinds could not be read from hattera.db: ${reason}` };
  }
}

// ── Closed threads are read-only for bots ──────────────────────────────

/** Who is writing: a bot (any tool, mention, hand-off or resumed turn), or
 * the owner (a message or a card edit). */
export type ThreadWriter = "bot" | "owner";

export type ThreadWritable = { ok: true } | { ok: false; status: 409 | 503; error: string };

/** What a bot reads when it tries to write to a closed thread. */
export const closedForBotsText = (title: string) =>
  `The thread "${title}" is closed: bots cannot post, ask or start work in it. The owner can reopen it.`;

/** What the owner reads when writing to a closed thread. */
export const closedForOwnerText = (title: string) => `The thread "${title}" is closed. Reopen it first.`;

/** The reason a hand-off queued in a thread gets when the thread closes
 * before it started; its requester reads it. */
export const closedBeforeStartText = (title: string) =>
  `The thread "${title}" was closed before this request started, so it was cancelled. The owner can reopen it.`;

/** The one check of plan open point 8: whether `writer` may write to, or
 * start work in, the room thread. Records off (`null`): every thread is
 * open, as before task threads. A record that cannot be read refuses, with
 * the store's error: a bot never writes into a thread that may be closed. */
export function roomThreadWritable(records: RoomThreads | null, thread: { threadId: string; title?: string }, writer: ThreadWriter = "bot"): ThreadWritable {
  if (!records) return { ok: true };
  const title = thread.title ?? thread.threadId;
  let record: RoomThreadRecord | null;
  try {
    record = records.get(thread.threadId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 503, error: `Hattera could not read whether the thread "${title}" is closed (${reason}), so nothing was written.` };
  }
  if (record?.status !== "closed") return { ok: true };
  return { ok: false, status: 409, error: writer === "owner" ? closedForOwnerText(title) : closedForBotsText(title) };
}

/** roomThreadWritable for the flows of the lead's tools and the owner's
 * routes: `by` is OWNER_ACTOR or a bot id. A refusal is a RoomThreadError. */
export function requireWritableThread(records: RoomThreads, task: { threadId: string; title: string }, by: string): void {
  const writable = roomThreadWritable(records, task, by === OWNER_ACTOR ? "owner" : "bot");
  if (!writable.ok) throw new RoomThreadError(writable.status, writable.error);
}

// ── Flows shared by the owner's routes and the lead's tools ────────────

/** A room as the flows need it. */
export interface RoomInfo {
  id: string;
  memberIds: readonly string[];
  /** The room's threads, as groups.json holds them. */
  tasks: ReadonlyArray<{ threadId: string; title: string }>;
}

/** What the flows need from the server outside hattera.db. */
export interface RoomThreadHost {
  /** The records while features.taskThreads is on and the spine runs;
   * null otherwise. */
  records(): RoomThreads | null;
  /** A room that has threads (not a bot-to-bot channel), or null. */
  room(groupId: string): RoomInfo | null;
  /** The room that holds this thread, or null. */
  roomOfThread(threadId: string): RoomInfo | null;
  /** A new thread in the room that does not change the thread the owner is
   * looking at; null when the room cannot take one. */
  createTask(groupId: string, title: string): { threadId: string; title: string } | null;
  /** Deletes a thread created by a create that could not write its row.
   * Throws when it cannot. */
  removeTask(groupId: string, threadId: string): void;
  /** A turn runs in the thread, or a hand-off of it is running (its own
   * turn, or work it waits on). Work queued but not started does not count. */
  working(groupId: string, threadId: string): boolean;
  /** Cancels the hand-offs of the thread that have not started, each with
   * `reason` for its requester; how many were cancelled. */
  cancelQueued(groupId: string, threadId: string, reason: string): number;
  /** One activity line in the thread, from the owner or a bot. */
  postActivity(threadId: string, text: string, by: string): void;
  /** The room's state changed: tell the clients. */
  changed(groupId: string): void;
}

function taskOf(room: RoomInfo, threadId: string) {
  const task = room.tasks.find((candidate) => candidate.threadId === threadId);
  if (!task) throw new RoomThreadError(404, `There is no thread ${threadId} in this room.`);
  return task;
}

/** The room's rows for threads it still has, by thread id. */
function liveRows(records: RoomThreads, room: RoomInfo): Map<string, RoomThreadRecord> {
  const live = new Set(room.tasks.map((task) => task.threadId));
  return new Map(records.forRoom(room.id).filter((record) => live.has(record.threadId)).map((record) => [record.threadId, record]));
}

export function listThreads(records: RoomThreads, room: RoomInfo): RoomThreadView[] {
  const rows = liveRows(records, room);
  return room.tasks.map((task) => viewOf(task, rows.get(task.threadId) ?? null));
}

/** Open threads of a kind other than `overview` that the room still has. */
export function openWorkThreads(records: RoomThreads, room: RoomInfo): number {
  return [...liveRows(records, room).values()].filter((record) => record.kind !== "overview" && record.status === "open").length;
}

export interface CreateThreadInput {
  kind: RoomThreadKind;
  title: string;
  card: TaskCard | null;
}

/** Creates the thread and its row in one step: the thread is made without
 * changing the owner's shown thread, and removed again if its row cannot be
 * written. An `overview` thread with no card needs no row. `announce` is
 * the activity line posted in the new thread, if any. */
export function createThread(host: RoomThreadHost, records: RoomThreads, room: RoomInfo, input: CreateThreadInput, by: string, announce?: string): RoomThreadView {
  const task = host.createTask(room.id, input.title);
  if (!task) throw new RoomThreadError(409, "This room cannot take a new thread.");
  let record: RoomThreadRecord | null = null;
  if (input.kind !== "overview") {
    try {
      record = records.insert({ threadId: task.threadId, groupId: room.id, kind: input.kind, card: input.card, createdBy: by });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        host.removeTask(room.id, task.threadId);
      } catch (removal) {
        throw new Error(`The thread record could not be written (${reason}), and the new thread ${task.threadId} could not be removed again: ${removal instanceof Error ? removal.message : String(removal)}`);
      }
      throw new Error(`The thread record could not be written, so the new thread was removed again: ${reason}`);
    }
  }
  if (announce) host.postActivity(task.threadId, announce, by);
  host.changed(room.id);
  return viewOf(task, record);
}

/** Replaces the card of an open thread that may hold one, bumps its
 * version and posts one activity line. */
export function editCard(host: RoomThreadHost, records: RoomThreads, room: RoomInfo, threadId: string, input: CardInput, by: string, names: CardFieldNames = API_FIELDS): RoomThreadView {
  const task = taskOf(room, threadId);
  const record = records.get(threadId);
  if (!record || record.kind === "overview") {
    throw new RoomThreadError(409, "An overview thread has no card. Create a task, decision or question thread for work that needs one.");
  }
  requireWritableThread(records, task, by);
  const card = checkCard(record.kind, input, names)!;
  const updated = records.setCard(threadId, card);
  host.postActivity(threadId, `Card updated (version ${updated.cardVersion})`, by);
  host.changed(room.id);
  return viewOf(task, updated);
}

/** Closes the thread into the room's Closed list. Refused while the
 * thread has a live run. Hand-offs queued in it that have not started are
 * cancelled, each requester told why (closedBeforeStartText). */
export function closeThread(host: RoomThreadHost, records: RoomThreads, room: RoomInfo, threadId: string, note: string | null, by: string): RoomThreadView {
  const task = taskOf(room, threadId);
  if (records.get(threadId)?.status === "closed") throw new RoomThreadError(409, "This thread is already closed.");
  if (host.working(room.id, threadId)) throw new RoomThreadError(409, "This thread has a live run: stop the turn first, then close it.");
  const closed = records.close(threadId, room.id, by, note);
  const cancelled = host.cancelQueued(room.id, threadId, closedBeforeStartText(task.title));
  host.postActivity(threadId, `Thread closed${note ? `: ${note}` : ""}${cancelled ? `; ${cancelled} queued request${cancelled === 1 ? "" : "s"} cancelled` : ""}`, by);
  host.changed(room.id);
  return viewOf(task, closed);
}

export function reopenThread(host: RoomThreadHost, records: RoomThreads, room: RoomInfo, threadId: string, by: string): RoomThreadView {
  const task = taskOf(room, threadId);
  if (records.get(threadId)?.status !== "closed") throw new RoomThreadError(409, "This thread is not closed.");
  const reopened = records.reopen(threadId);
  host.postActivity(threadId, `Thread reopened`, by);
  host.changed(room.id);
  return viewOf(task, reopened);
}

/** The line a lead's new thread starts with. */
export const leadOpenedLine = (kind: RoomThreadKind) => `Lead opened this ${kind} thread`;
