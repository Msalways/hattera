// Which thread of a room a request means (delegation-and-roles C5).
//
// A room record's `threadId` is the thread the owner last switched to, not a
// dispatch target: with several live threads, "whatever is shown" is the
// wrong place to send, post, stop or steer. Every path that acts on a room
// names its thread. These are the only readers of the shown thread outside a
// short allowlist, and the static test in room-thread-address.test.ts keeps it
// that way.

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
