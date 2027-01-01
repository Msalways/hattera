// The durable capacity queue (P2-12, migration 0063). Phase 1 queued a role
// run on one chosen bot, in process memory, and a room ask gave up after 30
// minutes. Now:
//
// - A delegated run that finds no free slot waits on its target: a role
//   (whichever bound bot frees a slot first; among several free, the one with
//   the most free slots, then the fewest runs today) or a named bot. It has
//   no bot (for a role) and no thread until it starts.
// - A lead's ask in a room task thread waits in the same line for its bot,
//   with no time cap. An ask whose frozen selection became unusable still
//   fails back to the lead when it would start (1b D2).
// - The queue drains in order on every run end and slot release, and from a
//   `capacity_recheck` timer (P2-10) while anything waits, so a release no
//   event announced is still seen. First in, first out per target: once an
//   entry of a target cannot start, no later entry of that target starts in
//   the same pass. One held for a usage limit (hold.ts) is passed over.
// - Rows live in hattera.db, so a queued run survives a restart.
//
// `plan` is pure: the runtime says which bots an entry may use and how many
// slots each has free, and carries out the assignments it returns.
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "./transaction.ts";

export type QueueEntryKind = "run" | "room_ask";
export type QueueTarget = { kind: "role"; id: string } | { kind: "bot"; id: string };

export interface QueueEntry {
  seq: number;
  kind: QueueEntryKind;
  /** The run id, or the room handoff node id of an ask. */
  ref: string;
  target: QueueTarget;
  enqueuedAt: number;
  payload: unknown;
}

/** Why nothing can serve an entry any more:
 * - `no_usable_bot`: its target (a role, or the bot it waits for) has no
 *   bot its requester may use now (unbound, gone, hidden, out of reach);
 * - `lead_gone`: the bot that asked for it is gone;
 * - `role_gone`: the role it waits on is gone;
 * - `not_queued`: it is no longer waiting (its run moved on, the ask
 *   ended). */
export type UnservableCause = "no_usable_bot" | "lead_gone" | "role_gone" | "not_queued";

/** What an entry may start on now, as the runtime sees it. */
export interface Candidates {
  /** Bots the entry may start on, whether or not they have a free slot. An
   * empty list means nothing can ever serve it (`unservable`). */
  bots: readonly string[];
  /** The one of them that takes it while it has a free slot; else any does. */
  first?: string;
  /** Why nothing can serve it, when `bots` is empty. */
  why?: string;
  /** The kind of that why, when `bots` is empty. */
  cause?: UnservableCause;
  /** It may not start yet, whatever slot is free (hold.ts): it is passed
   * over and holds up nobody behind it. */
  held?: boolean;
}

export interface PlanInput {
  candidates(entry: QueueEntry): Candidates;
  /** Slots `botId` has free now. */
  free(botId: string): number;
  /** Runs `botId` took today: the tie break between equally free bots. */
  runsToday(botId: string): number;
}

export interface QueuePlan {
  /** Entries to start now, on the bot given, in queue order. */
  start: { entry: QueueEntry; botId: string }[];
  /** Entries nothing can serve any more, with why and its kind (none
   * given: `not_queued` is never assumed; the caller treats it as a
   * failure). */
  unservable: { entry: QueueEntry; why: string; cause: UnservableCause | null }[];
}

export interface RunQueue {
  /** Adds an entry at the end of the line, or returns the one already
   * there. Call it inside the transaction that queues the run. */
  enqueue(entry: { kind: QueueEntryKind; ref: string; target: QueueTarget; payload?: unknown }): QueueEntry;
  get(kind: QueueEntryKind, ref: string): QueueEntry | null;
  /** Takes an entry out of the line; false when it was not there. */
  remove(kind: QueueEntryKind, ref: string): boolean;
  /** Every waiting entry, in queue order. */
  entries(): QueueEntry[];
  /** The entry's place among those waiting on the same target, from 1. */
  position(kind: QueueEntryKind, ref: string): number | null;
  /** What may start now; changes nothing. */
  plan(input: PlanInput): QueuePlan;
}

interface Row {
  seq: number;
  entry_kind: QueueEntryKind;
  ref: string;
  target_kind: "role" | "bot";
  target_id: string;
  enqueued_at: number;
  payload_json: string | null;
}

const toEntry = (row: Row): QueueEntry => ({
  seq: Number(row.seq),
  kind: row.entry_kind,
  ref: row.ref,
  target: { kind: row.target_kind, id: row.target_id },
  enqueuedAt: Number(row.enqueued_at),
  payload: row.payload_json === null ? null : JSON.parse(row.payload_json),
});

const targetKey = (target: QueueTarget) => `${target.kind}:${target.id}`;

export function createRunQueue(hdb: { db: DatabaseSync }, now: () => number = Date.now): RunQueue {
  const { db } = hdb;
  const get = (kind: QueueEntryKind, ref: string): QueueEntry | null => {
    const row = db.prepare("SELECT * FROM run_queue WHERE entry_kind = ? AND ref = ?").get(kind, ref) as Row | undefined;
    return row ? toEntry(row) : null;
  };
  const entries = (): QueueEntry[] => (db.prepare("SELECT * FROM run_queue ORDER BY seq").all() as unknown as Row[]).map(toEntry);

  return {
    enqueue({ kind, ref, target, payload }) {
      if (!ref || !target.id) throw new Error("A queue entry needs a ref and a target.");
      if (kind === "room_ask" && target.kind !== "bot") throw new Error("A room ask waits on its bot.");
      return inTransaction(db, () => {
        const existing = get(kind, ref);
        if (existing) return existing;
        db.prepare("INSERT INTO run_queue (entry_kind, ref, run_id, target_kind, target_id, enqueued_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(kind, ref, kind === "run" ? ref : null, target.kind, target.id, now(), payload === undefined ? null : JSON.stringify(payload));
        return get(kind, ref)!;
      });
    },
    get,
    remove(kind, ref) {
      return Number(db.prepare("DELETE FROM run_queue WHERE entry_kind = ? AND ref = ?").run(kind, ref).changes) === 1;
    },
    entries,
    position(kind, ref) {
      const entry = get(kind, ref);
      if (!entry) return null;
      const row = db.prepare("SELECT count(*) AS ahead FROM run_queue WHERE target_kind = ? AND target_id = ? AND seq < ?")
        .get(entry.target.kind, entry.target.id, entry.seq) as { ahead: number };
      return Number(row.ahead) + 1;
    },
    plan(input) {
      const free = new Map<string, number>();
      const freeOf = (botId: string) => {
        if (!free.has(botId)) free.set(botId, input.free(botId));
        return free.get(botId)!;
      };
      const blocked = new Set<string>();
      const plan: QueuePlan = { start: [], unservable: [] };
      for (const entry of entries()) {
        const key = targetKey(entry.target);
        if (blocked.has(key)) continue;
        const candidates = input.candidates(entry);
        if (!candidates.bots.length) {
          plan.unservable.push({ entry, why: candidates.why ?? "nothing can take it any more", cause: candidates.cause ?? null });
          continue;
        }
        if (candidates.held) continue;
        const open = [...new Set(candidates.bots)].filter((botId) => freeOf(botId) > 0)
          .sort((a, b) => freeOf(b) - freeOf(a) || input.runsToday(a) - input.runsToday(b) || (a < b ? -1 : a > b ? 1 : 0));
        const chosen = open.find((botId) => botId === candidates.first) ?? open[0];
        if (chosen === undefined) {
          blocked.add(key);
          continue;
        }
        free.set(chosen, freeOf(chosen) - 1);
        plan.start.push({ entry, botId: chosen });
      }
      return plan;
    },
  };
}
