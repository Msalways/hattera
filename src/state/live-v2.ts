// How the store keeps what the v2 live frames carry (UI-06): presence per bot
// (SV-03) and structured tool events per thread (SV-02). Pure folds, called
// from the reducer in store.tsx. A record that did not change keeps its
// object, so a view that selects one bot's presence is not woken by another's.
import type { Presence } from "../../shared/api/presence";
import type { ToolEvent } from "../../shared/tool-events";
import type { V2Frame } from "../../shared/wire";

/** Tool events kept per thread: enough for a turn's steps, bounded so a long
 * session does not grow the store. The transcript keeps every row. */
export const MAX_TOOL_EVENTS_PER_THREAD = 100;

export function withPresence(all: Record<string, Presence>, presence: Presence): Record<string, Presence> {
  const current = all[presence.botId];
  if (current && samePresence(current, presence)) return all;
  return { ...all, [presence.botId]: presence };
}

/** A whole list from GET /api/presence: bots it leaves out have none. Records
 * equal to the ones held are kept as they are. */
export function presenceFromList(all: Record<string, Presence>, list: readonly Presence[]): Record<string, Presence> {
  const next: Record<string, Presence> = {};
  for (const presence of list) {
    const current = all[presence.botId];
    next[presence.botId] = current && samePresence(current, presence) ? current : presence;
  }
  const keys = Object.keys(next);
  return keys.length === Object.keys(all).length && keys.every((key) => all[key] === next[key]) ? all : next;
}

/** A later event with the same id replaces the earlier one in place, so a
 * step keeps its position from running to done. */
export function withToolEvent(all: Record<string, ToolEvent[]>, threadId: string, event: ToolEvent): Record<string, ToolEvent[]> {
  const current = all[threadId] ?? [];
  const index = current.findIndex((candidate) => candidate.id === event.id);
  const next = index >= 0 ? current.map((candidate, at) => (at === index ? event : candidate)) : [...current, event];
  return { ...all, [threadId]: next.length > MAX_TOOL_EVENTS_PER_THREAD ? next.slice(-MAX_TOOL_EVENTS_PER_THREAD) : next };
}

function samePresence(a: Presence, b: Presence): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type TurnChangesFrame = Extract<V2Frame, { kind: "turn.changes" }>;

/** Turns kept per thread from live frames; the Changes tab reads the rest. */
export const MAX_TURN_CHANGES_PER_THREAD = 20;

/** A turn's frame replaces an earlier one for the same turn. */
export function withTurnChanges(all: Record<string, TurnChangesFrame[]>, frame: TurnChangesFrame): Record<string, TurnChangesFrame[]> {
  const current = (all[frame.threadId] ?? []).filter((held) => held.turnId !== frame.turnId);
  const next = [...current, frame];
  return { ...all, [frame.threadId]: next.length > MAX_TURN_CHANGES_PER_THREAD ? next.slice(-MAX_TURN_CHANGES_PER_THREAD) : next };
}

/** A file a chat card or an edit line asked a panel tab to show. `at`
 * makes a second ask for the same file a new one (it scrolls again). */
export interface PanelFileFocus {
  threadId: string;
  path: string;
  snapshotId?: string;
  /** A line of the file to show (UI-42: a reply's "total.ts line 14"). */
  line?: number;
  at: number;
}
