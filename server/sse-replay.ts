/**
 * The SSE resume buffer: the last N durable frames, so a reconnecting client
 * can ask for what it missed instead of re-hydrating.
 *
 * Streamed text deltas (`content.delta`) are replaceable: the finished
 * message (`item.completed`) is the authoritative copy, and a client that
 * reconnects mid-turn recovers from it. They arrive at ~16 frames/s per
 * streaming thread, so retaining them would push durable frames (messages,
 * config, tool results) out of the buffer within ~30 s of a turn and make
 * the client re-hydrate for no good reason. They are therefore never
 * retained, and they do not count as lost when judging whether a cursor can
 * still be honoured.
 */

export type ReplayEntry = {
  seq: number;
  kind: string;
  frame: string | null;
  clientFrame: string | null;
  payload: Record<string, unknown> | null;
};

/** A runtime frame carrying only a streamed fragment of text. */
export function isStreamDelta(payload: Record<string, unknown>): boolean {
  if (payload.kind !== "runtime") return false;
  const event = payload.event as { type?: unknown } | null | undefined;
  return event?.type === "content.delta";
}

/** Frames a later one replaces whole (S-UI-7): a bot's presence, one tool
 * step from running to finished, and one run's state (UI-06). Only the newest of each is kept, so
 * presence at a few frames a second per busy bot holds one slot per bot
 * instead of pushing durable frames out of the buffer. A client resuming
 * after the older one gets the newer, which says all the older did. */
export function supersedeKey(payload: Record<string, unknown>): string | undefined {
  if (payload.kind === "presence.changed") {
    const botId = (payload.presence as { botId?: unknown } | null | undefined)?.botId;
    return typeof botId === "string" ? `presence:${botId}` : undefined;
  }
  if (payload.kind === "tool.event") {
    const id = (payload.event as { id?: unknown } | null | undefined)?.id;
    return typeof id === "string" && typeof payload.threadId === "string" ? `tool:${payload.threadId}:${id}` : undefined;
  }
  if (payload.kind === "run.changed") return typeof payload.runId === "string" ? `run:${payload.runId}` : undefined;
  return undefined;
}

export function createReplayBuffer(max: number) {
  const entries: ReplayEntry[] = [];
  const newest = new Map<string, ReplayEntry>();
  const keyOf = new WeakMap<ReplayEntry, string>();
  // Sequence of the newest retained frame that was evicted. A cursor below
  // it has missed something that can no longer be replayed.
  let evictedThrough = 0;
  return {
    entries,
    /** Retain a frame. Stream deltas are skipped outright (no slot); a frame
     * that supersedes an earlier one takes that one's place in the count. */
    push(entry: ReplayEntry, payload: Record<string, unknown>): void {
      if (isStreamDelta(payload)) return;
      const key = supersedeKey(payload);
      if (key) {
        const older = newest.get(key);
        if (older) entries.splice(entries.indexOf(older), 1);
        newest.set(key, entry);
        keyOf.set(entry, key);
      }
      entries.push(entry);
      if (entries.length > max) {
        const evicted = entries.shift()!;
        evictedThrough = evicted.seq;
        const evictedKey = keyOf.get(evicted);
        if (evictedKey && newest.get(evictedKey) === evicted) newest.delete(evictedKey);
      }
    },
    /** Whether everything after `since` that is replayable is still held. */
    canResume(since: number, lastSeq: number): boolean {
      return since <= lastSeq && since >= evictedThrough;
    },
  };
}
