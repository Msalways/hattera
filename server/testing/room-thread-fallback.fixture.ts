// A deliberate shown-thread fallback, for room-thread-address.test.ts: the
// static check must fail on it with this file, its line and the function.
// Never imported by the server.
import type { GroupRecord } from "../store.ts";

export function dispatchIntoWhateverIsShown(group: GroupRecord, threadId?: string): string {
  return threadId ?? group.threadId;
}

export function readsThroughDestructuring(group: GroupRecord): string {
  const { threadId } = group;
  return threadId;
}
