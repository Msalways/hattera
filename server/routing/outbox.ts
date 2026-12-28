// The outbox (P2-11, run-lifecycle H2). A state change that someone must
// hear about (a delegated run ended, or a restart interrupted it) writes an
// outbox row in the same transaction, so the announcement exists exactly
// when the change does. After commit the row is delivered by the handler of
// its kind, which the runtime registers.
//
// At most once per key: `key` is unique (a second enqueue of the same key is
// the first row), and delivery claims the row by setting `delivered_at`
// before the handler acts, so a restart after a delivery never repeats it.
// A handler that throws un-claims its row, and an `outbox_retry` timer
// (P2-10) tries again later, up to MAX_DELIVERY_ATTEMPTS. Rows a stopped server did not deliver are
// delivered when the runtime starts delivery at boot. A row whose kind has
// no handler (its owner, the routing spine, is off) waits as it is.
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import type { TimerService } from "./timers.ts";

/** `start_review` (0082): a review chain's next review is due; its handler
 * routes and queues the review run (review-chain.ts). */
export type OutboxKind = "wake_requester" | "notify_owner" | "post_thread" | "start_review";

export interface OutboxRow {
  id: string;
  key: string;
  kind: OutboxKind;
  target: string;
  payload: unknown;
  createdAt: number;
  deliveredAt: number | null;
  attempts: number;
}

export type OutboxHandler = (row: OutboxRow) => void;

export interface Outbox {
  /** Writes the row, or returns the one already written under `key`. Call
   * it inside the transaction of the change it announces. */
  enqueue(row: { key: string; kind: OutboxKind; target: string; payload: unknown }): OutboxRow;
  get(id: string): OutboxRow | null;
  byKey(key: string): OutboxRow | null;
  /** Rows not delivered yet, oldest first. */
  undelivered(): OutboxRow[];
  /** The handler for a kind; one per kind. */
  handle(kind: OutboxKind, handler: OutboxHandler): void;
  /** Delivers one row: claimed, then handed to its kind's handler. False
   * when it was delivered already, or its kind has no handler yet. */
  deliver(id: string): boolean;
  /** Delivers every undelivered row whose kind has a handler, oldest first
   * (at boot, after the timers start). */
  deliverAll(): number;
}

interface Row {
  id: string;
  key: string;
  kind: OutboxKind;
  target: string;
  payload_json: string;
  created_at: number;
  delivered_at: number | null;
  attempts: number;
}

const toRow = (row: Row): OutboxRow => ({
  id: row.id,
  key: row.key,
  kind: row.kind,
  target: row.target,
  payload: JSON.parse(row.payload_json),
  createdAt: Number(row.created_at),
  deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at),
  attempts: Number(row.attempts),
});

/** Tries per row before it waits for the next boot's delivery. */
export const MAX_DELIVERY_ATTEMPTS = 8;
const retryDelay = (attempts: number) => Math.min(15_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);

export function createOutbox(hdb: { db: DatabaseSync }, timers: TimerService, options: { now?: () => number; report?: (message: string) => void } = {}): Outbox {
  const { db } = hdb;
  const now = options.now ?? Date.now;
  const report = options.report ?? ((message: string) => console.error(`[outbox] ${message}`));
  const handlers = new Map<OutboxKind, OutboxHandler>();

  const get = (id: string): OutboxRow | null => {
    const row = db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as Row | undefined;
    return row ? toRow(row) : null;
  };
  const byKey = (key: string): OutboxRow | null => {
    const row = db.prepare("SELECT * FROM outbox WHERE key = ?").get(key) as Row | undefined;
    return row ? toRow(row) : null;
  };

  function deliver(id: string): boolean {
    const row = get(id);
    if (!row || row.deliveredAt !== null) return false;
    const handler = handlers.get(row.kind);
    if (!handler) return false;
    const claimed = db.prepare("UPDATE outbox SET delivered_at = ?, attempts = attempts + 1 WHERE id = ? AND delivered_at IS NULL").run(now(), id);
    if (Number(claimed.changes) !== 1) return false;
    const delivering = get(id)!;
    try {
      handler(delivering);
    } catch (error) {
      db.prepare("UPDATE outbox SET delivered_at = NULL WHERE id = ?").run(id);
      const why = error instanceof Error ? error.message : String(error);
      if (delivering.attempts >= MAX_DELIVERY_ATTEMPTS) {
        report(`could not deliver ${row.kind} ${row.key} (try ${delivering.attempts}); it waits for the next start: ${why}`);
        return false;
      }
      timers.schedule("outbox_retry", id, now() + retryDelay(delivering.attempts));
      report(`could not deliver ${row.kind} ${row.key} (try ${delivering.attempts}); tried again later: ${why}`);
      return false;
    }
    return true;
  }

  function undelivered(): OutboxRow[] {
    return (db.prepare("SELECT * FROM outbox WHERE delivered_at IS NULL ORDER BY created_at, id").all() as unknown as Row[]).map(toRow);
  }

  return {
    enqueue({ key, kind, target, payload }) {
      const at = now();
      db.prepare("INSERT INTO outbox (id, key, kind, target, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING")
        .run(ulid(at), key, kind, target, JSON.stringify(payload ?? null), at);
      return byKey(key)!;
    },
    get,
    byKey,
    undelivered,
    handle(kind, handler) {
      if (handlers.has(kind)) throw new Error(`Outbox rows of kind ${kind} already have a handler.`);
      // With the first handler, so that no retry is used up while nobody
      // could deliver its row.
      if (!handlers.size) timers.handle("outbox_retry", (timer) => void deliver(timer.ref));
      handlers.set(kind, handler);
    },
    deliver,
    deliverAll() {
      let delivered = 0;
      for (const row of undelivered()) if (deliver(row.id)) delivered += 1;
      return delivered;
    },
  };
}
