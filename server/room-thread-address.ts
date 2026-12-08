// Which thread of a room a request means (delegation-and-roles C5).
//
// A room record's `threadId` is the thread the owner last switched to, not a
// dispatch target: with several live threads, "whatever is shown" is the
// wrong place to send, post, stop or steer. Every path that acts on a room
// names its thread. These are the only readers of the shown thread outside a
// short allowlist, and the static test in room-thread-address.test.ts keeps it
// that way.

import type { RoomThreadStatus } from "../shared/routing.ts";
import type { WireGroup } from "../shared/wire.ts";

type RoomThreads = Pick<WireGroup, "threadId" | "tasks" | "dm">;

/** Whether `threadId` is one of the room's threads. A bot-to-bot channel has
 * exactly one thread; a team room owns each of its tasks' threads. */
export function roomOwnsThread(group: RoomThreads, threadId: string): boolean {
  return group.dm
    ? group.threadId === threadId
    : Boolean(group.tasks?.some((task) => task.threadId === threadId));
}

/** Every thread of the room, the shown one first, each once. */
export function roomThreadIds(group: RoomThreads): string[] {
  return [...new Set([group.threadId, ...(group.dm ? [] : (group.tasks ?? []).map((task) => task.threadId))])];
}

/** The thread the owner's view of the room shows: for paging the transcript,
 * read cursors and other display. Never a dispatch target. */
export function shownThreadForDisplay(group: Pick<WireGroup, "threadId">): string {
  return group.threadId;
}

/** The one dispatch-path reader of the shown thread. An older owner client
 * (or a script on the HTTP API) that omits `threadId` means the thread it is
 * looking at, so the owner's HTTP ingress resolves a missing thread here;
 * with task threads off, a bot tool that omits its room's thread does the
 * same, so behaviour stays as before. Nothing else may guess a thread. */
export function shownThreadForLegacyClient(group: Pick<WireGroup, "threadId">): string {
  return group.threadId;
}

/** A room thread's kind (1b-01's records). Rooms list it once those records
 * exist; until then a listed thread carries its title only. */
export type RoomThreadKind = "overview" | "task" | "decision" | "question";

/** One thread of a room, as list_rooms and list_room_targets show it. With
 * task threads on, each carries its kind and status: a closed thread is
 * read-only for bots, so they do not post or ask there (A4). */
export interface RoomThreadListing {
  id: string;
  title: string;
  kind?: RoomThreadKind;
  status?: RoomThreadStatus;
}

/** How many of a room's threads a listing shows. */
export const ROOM_THREADS_LISTED = 20;

/** The room's threads for a bot's listing, newest first and capped, closed
 * ones after the open ones. `recordOf` gives a thread's kind and status
 * while task threads are on; without it a thread lists its title only, as
 * before task threads. A bot-to-bot channel is never listed, so it lists
 * nothing. */
export function roomThreadListing(group: RoomThreads,
  recordOf?: (threadId: string) => { kind: RoomThreadKind; status: RoomThreadStatus }): RoomThreadListing[] {
  if (group.dm) return [];
  const listed = (group.tasks ?? []).map((task): RoomThreadListing => {
    const record = recordOf?.(task.threadId);
    return { id: task.threadId, title: task.title, ...(record ? { kind: record.kind, status: record.status } : {}) };
  });
  return [...listed.filter((thread) => thread.status !== "closed"), ...listed.filter((thread) => thread.status === "closed")].slice(0, ROOM_THREADS_LISTED);
}

/** Which thread of `group` a bot's room tool (post_to_room, coordinate_bots
 * into another room) means. With task threads on the bot must name it; off,
 * a missing thread is the shown one, exactly as before task threads. */
export function botRoomThread(
  group: RoomThreads,
  requested: string | undefined,
  options: { taskThreads: boolean; listTool: "list_rooms" | "list_room_targets" },
): { ok: true; threadId: string } | { ok: false; status: 400 | 404; error: string } {
  const where = `${options.listTool} shows each room's threads`;
  if (requested === undefined) {
    return options.taskThreads
      ? { ok: false, status: 400, error: `name the thread: ${where}` }
      : { ok: true, threadId: shownThreadForLegacyClient(group) };
  }
  if (!/^[\w-]{1,128}$/.test(requested) || !roomOwnsThread(group, requested)) {
    return { ok: false, status: 404, error: `that room has no such thread: ${where}` };
  }
  return { ok: true, threadId: requested };
}
