import type { RuntimeEvent } from "../../shared/runtime-events";

/**
 * The in-flight text of one thread's current turn, folded from runtime
 * frames. It is display state only: never persisted, never sent anywhere,
 * and replaced by the stored message when that lands (`item.completed`).
 * Engine-agnostic: it reads normalized RuntimeEvents and nothing else.
 *
 * Frames can be replayed after a reconnect with their original content,
 * interleaved with newer frames. Order is decided by the SSE frame cursor
 * (`<streamId>:<seq>`), never by `createdAt` (millisecond resolution, not a
 * total order) and never by remembering ids:
 *
 *  - `seq` is assigned once per broadcast, strictly increasing within one
 *    server run (`streamId`), and a replayed frame keeps its original `seq`.
 *    So a frame at or below the newest `seq` already applied on this thread
 *    is a replay and is skipped. One number, however long the history.
 *  - A different `streamId` is a different server run: `seq` restarts, so
 *    everything held is dropped and the frame starts over (the store also
 *    clears all live turns when it hydrates a fresh snapshot).
 *  - A frame without a cursor cannot be ordered. It is applied, and the turn
 *    is flagged `joinedMidStream` instead of guessing at ordering.
 *  - Within the current turn, the ids of items already stored as messages
 *    are remembered so an undelivered delta for one of them cannot bring its
 *    text back, whatever its `seq`. Cleared with the turn.
 *
 * Memory is bounded: the text (tail-capped) plus a capped list of item ids.
 */
export interface LiveCursor {
  streamId: string;
  seq: number;
}

export interface LiveTurn {
  turnId: string | undefined;
  /** Streamed reasoning text for the turn (tail-capped). */
  reasoning: string;
  /** Streamed reply text not yet stored as a message (tail-capped). */
  reply: string;
  /** The reply item the current `reply` text belongs to, when frames say. */
  replyItemId: string | undefined;
  /** Text was dropped from the front to stay within LIVE_TURN_MAX_CHARS. */
  truncated: boolean;
  /** The turn finished; kept as a tombstone so a late or replayed frame for
   * it cannot start a phantom stream. Show nothing while this is true. */
  ended: boolean;
  /** First seen from a delta (or a frame with no cursor) rather than
   * `turn.started`, so earlier text of this turn may be missing. */
  joinedMidStream: boolean;
  /** Server run the cursor below belongs to; undefined until a cursor is seen. */
  streamId: string | undefined;
  /** Newest `seq` applied on this thread within `streamId`; -1 before any. */
  lastSeq: number;
  /** Assistant items of this turn already stored as messages (capped). */
  completedItems: string[];
  /** The last stored message when the reasoning began: the thought sits right
   * after it, where the thinking happened in the stream. */
  anchorId: string | undefined;
  /** Server time (ms) of the first reasoning text; undefined when unmeasured. */
  thoughtStartedAt: number | undefined;
  /** Server time (ms) of the first event that was not reasoning, after it. */
  thoughtEndedAt: number | undefined;
  /** That closing event was a stored item (a tool call or a message), so reasoning
   * that follows is a new thought even if no anchor has moved yet. */
  thoughtBoundary: boolean;
  /** Earlier thoughts of this turn, oldest first. `reasoning` and the anchor and
   * times above always describe the newest one, still streaming or just closed.
   * Reasoning that resumes after a tool call starts a new segment at its real
   * place instead of being appended to the one before it. Capped. */
  thoughts: ThoughtSegment[];
}

/** One closed thought of a live turn: where it sits, when, and what it said. */
export interface ThoughtSegment {
  anchorId: string | undefined;
  startedAt: number | undefined;
  endedAt: number | undefined;
  text: string;
}

/** Thought segments kept for one live turn; far above any realistic turn. */
const THOUGHT_SEGMENTS_MAX = 32;

/** One finished thought, kept on the client after its turn ends. Display
 * state only: the server does not store reasoning, so a reload drops it. */
export interface ThoughtRecord {
  turnId: string | undefined;
  anchorId: string | undefined;
  /** Server time (ms) the thinking began; places the thought by time when its
   * anchor message was not loaded (a thread not yet opened). */
  startedAt: number | undefined;
  text: string;
  /** Whole seconds, never below 1; null when the timing was not measured. */
  seconds: number | null;
}

/** Thoughts kept per thread; far above any realistic session, bounded. */
export const THOUGHTS_MAX = 100;

function eventMs(event: RuntimeEvent): number | undefined {
  const at = Date.parse(event.createdAt);
  return Number.isFinite(at) ? at : undefined;
}

function thoughtSeconds(startedAt: number | undefined, endedAt: number | undefined): number | null {
  return startedAt !== undefined && endedAt !== undefined ? Math.max(1, Math.round((endedAt - startedAt) / 1000)) : null;
}

/** The newest thought a turn holds, or null when it streamed no reasoning.
 * `endedAt` stands in when no later event closed it (the turn ended first). */
export function thoughtOf(live: LiveTurn, endedAt?: number): ThoughtRecord | null {
  if (!live.reasoning) return null;
  return {
    turnId: live.turnId,
    anchorId: live.anchorId,
    startedAt: live.thoughtStartedAt,
    text: live.reasoning,
    seconds: thoughtSeconds(live.thoughtStartedAt, live.thoughtEndedAt ?? endedAt),
  };
}

/** Every thought a turn holds, in the order they were thought: the earlier
 * segments, then the newest (see `thoughtOf`). */
export function thoughtsOf(live: LiveTurn, endedAt?: number): ThoughtRecord[] {
  const earlier = live.thoughts.map((segment): ThoughtRecord => ({
    turnId: live.turnId,
    anchorId: segment.anchorId,
    startedAt: segment.startedAt,
    text: segment.text,
    seconds: thoughtSeconds(segment.startedAt, segment.endedAt),
  }));
  const newest = thoughtOf(live, endedAt);
  return newest ? [...earlier, newest] : earlier;
}

/** The stored message a thought sits after: its anchor when that message is in
 * the transcript, else the last message stored at or before the thinking began
 * (the anchor can be missing when the thread's messages were not loaded yet).
 * Null means the end of the transcript. */
export function resolveThoughtAnchor(
  messages: ReadonlyArray<{ id: string; at: number; role?: string }>,
  ids: ReadonlySet<string>,
  anchorId: string | undefined,
  startedAt: number | undefined,
): string | null {
  if (anchorId !== undefined && ids.has(anchorId)) {
    // The anchor is this window's last message when the thinking began. A
    // message the server ordered before the person's request (a first turn's
    // routed-model notice) can arrive after it, so a request already sent
    // when the thinking began may follow the anchor: the thought belongs to
    // the turn that request started, so it goes after it.
    let index = messages.findIndex((message) => message.id === anchorId);
    while (startedAt !== undefined && messages[index + 1]?.role === "user" && messages[index + 1]!.at < startedAt) index++;
    return messages[index]!.id;
  }
  if (startedAt === undefined) return null;
  let found: string | null = null;
  for (const message of messages) if (message.at <= startedAt) found = message.id;
  return found;
}

/** Per stream (reasoning, reply): enough for any realistic turn, bounded so a
 * runaway stream cannot grow client memory without limit. */
export const LIVE_TURN_MAX_CHARS = 64_000;
/** Completed item ids kept for one turn; far above any realistic turn. */
const COMPLETED_ITEMS_MAX = 256;

/** Parse an SSE `id:` value, `<streamId>:<seq>`. Null when it is not one. */
export function parseFrameCursor(lastEventId: string | undefined | null): LiveCursor | undefined {
  if (!lastEventId) return undefined;
  const colon = lastEventId.lastIndexOf(":");
  if (colon <= 0) return undefined;
  const suffix = lastEventId.slice(colon + 1);
  // decimal digits only: Number() would also take "", "1e2" and "0x10"
  if (!/^[0-9]+$/.test(suffix)) return undefined;
  const seq = Number(suffix);
  return Number.isSafeInteger(seq) ? { streamId: lastEventId.slice(0, colon), seq } : undefined;
}

function fresh(turnId: string | undefined, cursor: LiveCursor | undefined, joinedMidStream: boolean): LiveTurn {
  return {
    turnId,
    reasoning: "",
    reply: "",
    replyItemId: undefined,
    truncated: false,
    ended: false,
    // no cursor: ordering is unknown, so earlier text may be missing
    joinedMidStream: joinedMidStream || !cursor,
    streamId: cursor?.streamId,
    lastSeq: cursor ? cursor.seq : -1,
    completedItems: [],
    anchorId: undefined,
    thoughtStartedAt: undefined,
    thoughtEndedAt: undefined,
    thoughtBoundary: false,
    thoughts: [],
  };
}

function appendCapped(current: string, delta: string): { text: string; truncated: boolean } {
  const joined = current + delta;
  return joined.length > LIVE_TURN_MAX_CHARS
    ? { text: joined.slice(joined.length - LIVE_TURN_MAX_CHARS), truncated: true }
    : { text: joined, truncated: false };
}

/** Stamp a turn with the cursor it has now applied. */
function stamp(turn: LiveTurn, cursor: LiveCursor | undefined): LiveTurn {
  return cursor ? { ...turn, streamId: cursor.streamId, lastSeq: cursor.seq } : turn;
}

/** The live turn an event belongs to: the current one, or a new one when the
 * event names a different turn (it is newer, or the cursor would have
 * rejected it as a replay). */
function turnFor(live: LiveTurn | undefined, event: RuntimeEvent, cursor: LiveCursor | undefined, joinedMidStream: boolean): LiveTurn {
  if (!live) return fresh(event.turnId, cursor, joinedMidStream);
  // a frame that names no turn can only belong to the one in flight
  if (live.turnId === event.turnId || event.turnId === undefined) return live;
  return fresh(event.turnId, cursor, joinedMidStream);
}

/**
 * Fold one runtime event into a thread's live turn. Pure; returns `live`
 * itself when the event changes nothing so callers can skip a re-render.
 * `cursor` is the frame's SSE cursor (see `parseFrameCursor`).
 */
export function foldLiveTurn(live: LiveTurn | undefined, event: RuntimeEvent, cursor?: LiveCursor, anchorId?: string): LiveTurn | undefined {
  const replay = !!cursor && !!live && live.streamId === cursor.streamId && cursor.seq <= live.lastSeq;
  const folded = foldOrdered(live, event, cursor, anchorId);
  const next = replay ? folded : endThought(folded, event);
  // A frame we could not order was applied: earlier text may be missing or
  // out of order, whatever turn it landed on. The known {streamId, lastSeq}
  // boundary is kept.
  return !cursor && next && next !== live && !next.joinedMidStream ? { ...next, joinedMidStream: true } : next;
}

/** Thinking ends at the first event after it that is not more reasoning. */
function endThought(next: LiveTurn | undefined, event: RuntimeEvent): LiveTurn | undefined {
  if (!next || next.thoughtStartedAt === undefined || next.thoughtEndedAt !== undefined) return next;
  if (event.type === "turn.started" || (event.type === "content.delta" && event.streamKind === "reasoning_text")) return next;
  const at = eventMs(event);
  if (at === undefined) return next;
  const boundary = event.type === "item.started" || event.type === "item.completed";
  return { ...next, thoughtEndedAt: at, thoughtBoundary: boundary };
}

function foldOrdered(live: LiveTurn | undefined, event: RuntimeEvent, cursor: LiveCursor | undefined, anchorId?: string): LiveTurn | undefined {
  if (cursor && live) {
    // a different server run restarts `seq`: nothing held is comparable
    if (live.streamId !== undefined && live.streamId !== cursor.streamId) live = undefined;
    // at or below what this thread already applied: a replay
    else if (live.streamId !== undefined && cursor.seq <= live.lastSeq) return live;
  }
  switch (event.type) {
    case "turn.started": {
      const turn = turnFor(live, event, cursor, false);
      // a start for the turn already in flight changes nothing
      return turn === live ? live : turn;
    }
    case "content.delta": {
      if (!event.delta) return live;
      const turn = turnFor(live, event, cursor, true);
      if (turn.ended) return live;
      // an item already stored as a message must not stream again
      if (event.itemId && turn.completedItems.includes(event.itemId)) return live;
      if (event.streamKind === "reasoning_text") {
        const began = turn.reasoning === "" && turn.thoughtStartedAt === undefined;
        // Reasoning that resumes after something was stored in between (a tool
        // call, a message) is a new thought at its own place; the one before
        // keeps its text, anchor and end time.
        const resumed = !began && turn.thoughtEndedAt !== undefined && (turn.thoughtBoundary || anchorId !== turn.anchorId);
        if (resumed) {
          const closed: ThoughtSegment = { anchorId: turn.anchorId, startedAt: turn.thoughtStartedAt, endedAt: turn.thoughtEndedAt, text: turn.reasoning };
          const next = appendCapped("", event.delta);
          return stamp({
            ...turn,
            thoughts: [...turn.thoughts, closed].slice(-THOUGHT_SEGMENTS_MAX),
            reasoning: next.text,
            truncated: turn.truncated || next.truncated,
            anchorId,
            thoughtStartedAt: eventMs(event),
            thoughtEndedAt: undefined,
            thoughtBoundary: false,
          }, cursor);
        }
        const next = appendCapped(turn.reasoning, event.delta);
        return stamp({
          ...turn,
          reasoning: next.text,
          truncated: turn.truncated || next.truncated,
          // the same thought carrying on: it is open again until something else happens
          ...(turn.thoughtEndedAt !== undefined ? { thoughtEndedAt: undefined, thoughtBoundary: false } : {}),
          ...(began ? { anchorId, thoughtStartedAt: eventMs(event) } : {}),
        }, cursor);
      }
      // A reply belongs to one item: text for a different item starts over.
      const sameItem = !event.itemId || turn.replyItemId === undefined || turn.replyItemId === event.itemId;
      const next = appendCapped(sameItem ? turn.reply : "", event.delta);
      return stamp(
        { ...turn, reply: next.text, replyItemId: event.itemId ?? turn.replyItemId, truncated: turn.truncated || next.truncated },
        cursor,
      );
    }
    case "item.completed": {
      if (event.itemType !== "assistant_text" || !live || live.ended) return live;
      // a stored message for another turn leaves this turn's reply alone
      if (event.turnId !== undefined && event.turnId !== live.turnId) return live;
      const completedItems = event.itemId && !live.completedItems.includes(event.itemId)
        ? [...live.completedItems, event.itemId].slice(-COMPLETED_ITEMS_MAX)
        : live.completedItems;
      // The stored message is the authoritative copy of the reply it owns;
      // text streaming for a different item stays.
      const owns = !event.itemId || live.replyItemId === undefined || live.replyItemId === event.itemId;
      return stamp(owns ? { ...live, reply: "", replyItemId: undefined, completedItems } : { ...live, completedItems }, cursor);
    }
    case "turn.completed": {
      const turn = turnFor(live, event, cursor, false);
      if (turn === live && live.ended) return live;
      // Also tombstones a turn we never saw start, so a straggler delta
      // cannot reopen it.
      return stamp({ ...turn, reasoning: "", reply: "", replyItemId: undefined, thoughts: [], ended: true }, cursor);
    }
    default:
      return live;
  }
}

/** What to render for a thread: null when nothing is streaming. */
export function visibleLiveTurn(live: LiveTurn | undefined): LiveTurn | null {
  return live && !live.ended && (live.reasoning || live.reply) ? live : null;
}
