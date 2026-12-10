// The lead's room thread tools behind /api/internal (phase 1b, 1b-02):
//   POST /api/internal/room-threads                    create_room_thread  { groupId?, kind, title, card? }
//   POST /api/internal/room-threads/:threadId/card     update_task_card    { card }
//   POST /api/internal/room-threads/:threadId/close    close_room_thread   { note? }
//   POST /api/internal/room-threads/:threadId/discussion  close_discussion { outcome, text }
//
// Rules:
// - Only a bot bound to the `lead` role that is a member of the room may
//   call them (403 otherwise). The tools are shown only to such a bot, and
//   only while features.taskThreads is on; the check here is the authority.
// - A room keeps at most 12 open task, decision and question threads, and
//   one turn opens at most 4.
// - Creating posts one activity line in the new thread and starts no turn;
//   the owner's shown thread does not move. Closing moves the thread to the
//   room's Closed list. The flows are room-threads.ts's, shared with the
//   owner's routes.
// - close_discussion posts the lead's decision or question in the thread
//   and ends its discussion (discussions.ts).
import { checkOutcomeText, closeDiscussion, parseOutcome, type DiscussionHost } from "./discussions.ts";
import {
  checkCard,
  checkNote,
  checkTitle,
  closeThread,
  createThread,
  editCard,
  leadOpenedLine,
  openWorkThreads,
  parseKind,
  RoomThreadError,
  TOOL_FIELDS,
  type CardInput,
  type RoomInfo,
  type RoomThreadHost,
} from "./room-threads.ts";

/** Open task, decision and question threads one room may hold. */
export const MAX_OPEN_WORK_THREADS = 12;
/** Threads one turn may open. */
export const MAX_THREADS_CREATED_PER_TURN = 4;

const PATH = /^\/api\/internal\/room-threads(?:\/([\w-]+)\/(card|close|discussion))?$/;
const OFF = "Room thread tools need features.taskThreads with the routing spine; they are off.";

export interface RoomThreadInternalDeps {
  host: RoomThreadHost;
  /** Discussions in the room's threads (1b-05). */
  discussions: DiscussionHost;
  /** The bots bound to the lead role. Throws when the roles cannot be read. */
  leadBots(): readonly string[];
  /** The turn's source conversation belongs to the calling bot. */
  sourceOk(botId: string, threadId: string): boolean;
}

/** The calling turn, as its internal capability says. The object is the
 * turn's own: creations are counted per object. */
export interface RoomThreadCaller {
  botId: string;
  threadId: string;
}

export interface RoomThreadReply {
  status: number;
  body: Record<string, unknown>;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The handler, or null for a path that is not its own. `readBody` is the
 * internal route's reader, which checks the capability is still live. */
export function createRoomThreadInternal(deps: RoomThreadInternalDeps) {
  const created = new WeakMap<RoomThreadCaller, number>();

  function lead(caller: RoomThreadCaller, room: RoomInfo): void {
    if (!room.memberIds.includes(caller.botId) || !deps.leadBots().includes(caller.botId)) {
      throw new RoomThreadError(403, "Only the room's lead (a member bound to the lead role) can open, edit or close its threads. Ask the lead, or the owner.");
    }
  }

  function roomOf(threadId: string): RoomInfo {
    const room = deps.host.roomOfThread(threadId);
    if (!room) throw new RoomThreadError(404, `There is no room thread ${threadId}. list_rooms shows each room's threads.`);
    return room;
  }

  return async function handle(method: string, path: string, readBody: () => Promise<unknown>, caller: RoomThreadCaller): Promise<RoomThreadReply | null> {
    const match = PATH.exec(path);
    if (!match || method !== "POST") return null;
    const threadId = match[1];
    const action = match[2];
    const records = deps.host.records();
    if (!records) return { status: 409, body: { error: OFF } };
    if (!deps.sourceOk(caller.botId, caller.threadId)) return { status: 403, body: { error: "source conversation does not belong to sender" } };
    try {
      const body = record(await readBody());
      if (!threadId) {
        const room = typeof body.groupId === "string" && body.groupId ? deps.host.room(body.groupId) : deps.host.roomOfThread(caller.threadId);
        if (!room) throw new RoomThreadError(404, typeof body.groupId === "string" && body.groupId ? `There is no room ${body.groupId}.` : "Name the room with group_id; this conversation is not a room.");
        lead(caller, room);
        const kind = parseKind(body.kind, TOOL_FIELDS);
        if (kind === "overview") throw new RoomThreadError(400, "kind must be task, decision or question: a room's overview thread is its open chat.", TOOL_FIELDS.kind);
        const title = checkTitle(body.title, TOOL_FIELDS);
        const card = checkCard(kind, body.card as CardInput | undefined, TOOL_FIELDS);
        const already = created.get(caller) ?? 0;
        if (already >= MAX_THREADS_CREATED_PER_TURN) {
          throw new RoomThreadError(429, `You have already opened ${already} threads this turn, which is the limit. Finish your turn; open the rest next turn.`);
        }
        const open = openWorkThreads(records, room);
        if (open >= MAX_OPEN_WORK_THREADS) {
          throw new RoomThreadError(409, `This room already has ${open} open task, decision or question threads (the cap is ${MAX_OPEN_WORK_THREADS}). Close one with close_room_thread first.`);
        }
        const view = createThread(deps.host, records, room, { kind, title, card }, caller.botId, leadOpenedLine(kind));
        created.set(caller, already + 1);
        return { status: 201, body: { threadId: view.threadId, title: view.title, kind: view.kind, groupId: room.id } };
      }
      const room = roomOf(threadId);
      lead(caller, room);
      if (action === "card") {
        const view = editCard(deps.host, records, room, threadId, record(body.card), caller.botId, TOOL_FIELDS);
        return { status: 200, body: { threadId, title: view.title, cardVersion: view.cardVersion } };
      }
      if (action === "discussion") {
        const outcome = parseOutcome(body.outcome);
        const closed = closeDiscussion(deps.host, deps.discussions, records, room, threadId, outcome, checkOutcomeText(body.text), caller.botId);
        const title = room.tasks.find((task) => task.threadId === threadId)?.title ?? threadId;
        return { status: 200, body: { threadId, title, outcome, status: closed.status, roundsUsed: closed.roundsUsed, budget: closed.budget } };
      }
      const view = closeThread(deps.host, records, room, threadId, checkNote(body.note, TOOL_FIELDS), caller.botId);
      return { status: 200, body: { threadId, title: view.title, status: view.status } };
    } catch (error) {
      if (error instanceof RoomThreadError) return { status: error.status, body: { error: error.message, ...(error.field ? { field: error.field } : {}) } };
      throw error;
    }
  };
}
