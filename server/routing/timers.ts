// Durable timers (P2-10, plan section 3, timers). One table and one
// scheduler for everything the spine must do later: resume a waiting run at
// its account's reset, move the lead back to its own model, and later lease
// expiry (P2-18), capacity rechecks (P2-12), outbox retries (P2-11) and
// backups (P2-15).
//
// - One in-process alarm, set to the earliest due timer whose kind has a
//   handler, and set again after every change. A long wait is cut into
//   steps of at most an hour, so a clock that jumps (a sleep) is caught up.
// - A due timer fires once: it is claimed by an UPDATE that only a pending
//   row passes, so two schedulers racing on one timer fire it once, and a
//   restart never fires a fired timer again.
// - Overdue timers fire in due order when the scheduler starts, which the
//   spine does only after the boot pass's orphan sweep.
// - Handlers are registered by kind. A due timer whose kind has no handler
//   is reported once and left pending, never dropped. A kind at rest, whose
//   owner does not run (the routing spine is off), is left pending and not
//   reported.
// - A handler that throws gets its timer back as pending, later, a few
//   times; then it stays fired and the failure is reported. While it is the
//   disk that fails, no try counts as the last.
// - A database that cannot be read or written (a full disk) is said once and
//   tried again every few minutes. An alarm never throws: that would restart
//   the server.
//
// Due times are wall-clock times, which is right for vendor resets.
import type { DatabaseSync } from "node:sqlite";

import { mayPass } from "../hdb/damage.ts";
import { ulid } from "../hdb/ulid.ts";
import { inTransaction } from "./transaction.ts";

// workspace_janitor and evidence_prune: lane W (P2-21, P2-22), added to the
// table's CHECK by migration 0070. review_recheck: a review chain that waits
// tries to start its review again (review-chain.ts, 0082).
// review_wait_deadline: a sampled chain's wait for the owner reaches its
// end (review-chain.ts SAMPLE_OWNER_WAIT_MS, 0086), or the lead's time to
// judge work it reads (LEAD_READS_MS; its ref starts with lead_read:). old_records: the daily
// clearing of what is too old to keep; the ref says which (old-records.ts, 0108).
const OF_THE_SPINE = ["run_resume", "lead_switch_back", "lease_expiry", "capacity_recheck", "workspace_janitor", "evidence_prune", "review_recheck", "review_wait_deadline"] as const;
export const TIMER_KINDS = [...OF_THE_SPINE, "outbox_retry", "backup", "old_records"] as const;
export type TimerKind = (typeof TIMER_KINDS)[number];
/** The routing spine's kinds, by name. Every other kind belongs to the store
 * (hdb/store.ts) and fires on every install. */
export const SPINE_TIMER_KINDS: readonly TimerKind[] = OF_THE_SPINE;
export type TimerState = "pending" | "fired" | "cancelled";

export interface Timer {
  id: string;
  kind: TimerKind;
  ref: string;
  dueAt: number;
  state: TimerState;
  firedAt: number | null;
  attempts: number;
  createdAt: number;
  payload: unknown;
}

export type TimerHandler = (timer: Timer) => void | Promise<void>;

/** The process alarm; tests replace it with a test clock. */
export interface Alarm {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const REAL_ALARM: Alarm = {
  set(callback, ms) {
    const handle = setTimeout(callback, Math.max(0, ms));
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The longest single alarm: a later timer is reached in steps. */
export const MAX_ALARM_MS = 3_600_000;
/** How often a handler that throws is tried in all. */
export const MAX_ATTEMPTS = 5;
/** When a database that could not be read or written is tried again. */
export const DATABASE_RETRY_MS = 5 * 60_000;
const retryDelay = (attempts: number) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), MAX_ALARM_MS);

export interface TimerService {
  /** A pending timer of this kind for `ref`, due at `dueAt`: a new one, or
   * the pending one moved. */
  schedule(kind: TimerKind, ref: string, dueAt: number, payload?: unknown): Timer;
  /** Cancels the pending timer of this kind for `ref`; null when none. */
  cancel(kind: TimerKind, ref: string): Timer | null;
  /** Pending timers, in due order. */
  pending(filter?: { kind?: TimerKind; ref?: string }): Timer[];
  /** Every timer of this kind for `ref`, oldest first. */
  history(kind: TimerKind, ref: string): Timer[];
  /** The handler for a kind; one per kind. */
  handle(kind: TimerKind, handler: TimerHandler): void;
  /** The owner of these kinds does not run: their handlers go, and their
   * timers wait as they are, unreported. */
  rest(kinds: readonly TimerKind[]): void;
  /** The owner of these kinds runs: a due one without a handler is reported. */
  wake(kinds: readonly TimerKind[]): void;
  /** Fires every overdue timer in due order, then keeps the alarm set. */
  start(): Promise<void>;
  /** Fires every due timer that has a handler, in due order; returns them.
   * The alarm calls it; tests call it after moving the test clock. */
  fireDue(): Promise<Timer[]>;
  /** After a sleep, which no alarm counts: fires what came due, as the alarm
   * would. Never rejects; does nothing before start or after stop. */
  catchUp(): Promise<void>;
  stop(): void;
}

interface Row {
  id: string;
  kind: TimerKind;
  ref: string;
  due_at: number;
  state: TimerState;
  fired_at: number | null;
  attempts: number;
  created_at: number;
  payload_json: string | null;
}

const toTimer = (row: Row): Timer => ({
  id: row.id,
  kind: row.kind,
  ref: row.ref,
  dueAt: Number(row.due_at),
  state: row.state,
  firedAt: row.fired_at === null ? null : Number(row.fired_at),
  attempts: Number(row.attempts),
  createdAt: Number(row.created_at),
  payload: row.payload_json === null ? null : JSON.parse(row.payload_json),
});

export interface TimerServiceOptions {
  now?: () => number;
  alarm?: Alarm;
  /** Where a timer that cannot fire is reported. */
  report?: (message: string) => void;
  /** Told why when the database cannot be read or written, and null when it
   * works again. */
  database?: (failure: string | null) => void;
}

export function createTimerService(hdb: { db: DatabaseSync }, options: TimerServiceOptions = {}): TimerService {
  const { db } = hdb;
  const now = options.now ?? Date.now;
  const alarm = options.alarm ?? REAL_ALARM;
  const report = options.report ?? ((message: string) => console.error(`[timers] ${message}`));
  const handlers = new Map<TimerKind, TimerHandler>();
  const resting = new Set<TimerKind>();
  const reportedUnhandled = new Set<string>();
  let started = false;
  let stopped = false;
  let armed: unknown = null;
  let firing: Promise<Timer[]> | null = null;
  let again = false;
  /** Why the database cannot be read or written now, as it was last said. */
  let failing: string | null = null;

  const get = (id: string): Timer | null => {
    const row = db.prepare("SELECT * FROM timers WHERE id = ?").get(id) as Row | undefined;
    return row ? toTimer(row) : null;
  };
  const pendingOf = (kind: TimerKind, ref: string): Timer | null => {
    const row = db.prepare("SELECT * FROM timers WHERE kind = ? AND ref = ? AND state = 'pending'").get(kind, ref) as Row | undefined;
    return row ? toTimer(row) : null;
  };
  const handledKinds = () => [...handlers.keys()];
  const kindList = (kinds: readonly string[]) => kinds.map(() => "?").join(", ");

  function arm(): void {
    if (armed !== null) {
      alarm.clear(armed);
      armed = null;
    }
    if (!started || stopped) return;
    const kinds = handledKinds();
    if (!kinds.length) return;
    const next = db.prepare(`SELECT min(due_at) AS due FROM timers WHERE state = 'pending' AND kind IN (${kindList(kinds)})`).get(...kinds) as { due: number | null };
    if (next.due === null) return;
    const wait = Math.min(Math.max(0, Number(next.due) - now()), MAX_ALARM_MS);
    armed = alarm.set(() => void ring(), wait);
  }

  async function ring(): Promise<void> {
    if (armed !== null) alarm.clear(armed);
    armed = null;
    try {
      await fireDue();
      if (failing !== null) options.database?.(null);
      failing = null;
    } catch (error) {
      // Stopped meanwhile: the database is closed.
      if (stopped) return;
      const why = error instanceof Error ? error.message : String(error);
      // Said again when the reason is another one: full, and then damaged.
      if (why !== failing) {
        report(`hattera.db cannot be read or written; its timers are tried again every ${DATABASE_RETRY_MS / 60_000} minutes: ${why}`);
        options.database?.(why);
      }
      failing = why;
      if (armed !== null) alarm.clear(armed);
      armed = alarm.set(() => void ring(), DATABASE_RETRY_MS);
    }
  }

  /** Due pending timers no handler takes: said once each, left pending. */
  function reportUnhandled(at: number): void {
    const kinds = [...handledKinds(), ...resting];
    const rows = db.prepare(`SELECT * FROM timers WHERE state = 'pending' AND due_at <= ?${kinds.length ? ` AND kind NOT IN (${kindList(kinds)})` : ""} ORDER BY due_at, id`)
      .all(at, ...kinds) as unknown as Row[];
    for (const row of rows) {
      if (reportedUnhandled.has(row.id)) continue;
      reportedUnhandled.add(row.id);
      report(`timer ${row.id} (${row.kind} for ${row.ref}) is due but no handler takes ${row.kind}; it stays pending`);
    }
  }

  /** The next due timer a handler takes, claimed; null when none. */
  function claimNext(): Timer | null {
    const kinds = handledKinds();
    if (!kinds.length) return null;
    for (;;) {
      const at = now();
      const row = db.prepare(`SELECT * FROM timers WHERE state = 'pending' AND due_at <= ? AND kind IN (${kindList(kinds)}) ORDER BY due_at, id LIMIT 1`)
        .get(at, ...kinds) as Row | undefined;
      if (!row) return null;
      const claimed = db.prepare("UPDATE timers SET state = 'fired', fired_at = ?, attempts = attempts + 1 WHERE id = ? AND state = 'pending'").run(at, row.id);
      // Another scheduler took it first: look again.
      if (Number(claimed.changes) === 1) return get(row.id);
    }
  }

  /** A handler threw: the timer is pending again later, unless it has had
   * its tries or a newer timer of its kind and ref took its place. */
  function failed(timer: Timer, error: unknown): void {
    const why = error instanceof Error ? error.message : String(error);
    if ((timer.attempts >= MAX_ATTEMPTS && !mayPass(error)) || pendingOf(timer.kind, timer.ref)) {
      report(`timer ${timer.id} (${timer.kind} for ${timer.ref}) failed on try ${timer.attempts} and is not tried again: ${why}`);
      return;
    }
    db.prepare("UPDATE timers SET state = 'pending', fired_at = NULL, due_at = ? WHERE id = ? AND state = 'fired'").run(now() + retryDelay(timer.attempts), timer.id);
    report(`timer ${timer.id} (${timer.kind} for ${timer.ref}) failed on try ${timer.attempts}; tried again later: ${why}`);
  }

  /** Kept until it is written: a disk that fills up meanwhile must not leave
   * a timer fired that never did its work, with none after it. */
  const owed: [Timer, unknown][] = [];
  function settleOwed(): void {
    for (; owed.length; owed.shift()) failed(...owed[0]!);
  }

  async function fireLoop(): Promise<Timer[]> {
    const fired: Timer[] = [];
    settleOwed();
    do {
      again = false;
      for (let timer = claimNext(); timer && !stopped; timer = claimNext()) {
        fired.push(timer);
        try {
          await handlers.get(timer.kind)!(timer);
        } catch (error) {
          owed.push([timer, error]);
          settleOwed();
        }
      }
      reportUnhandled(now());
    } while (again && !stopped);
    return fired;
  }

  function fireDue(): Promise<Timer[]> {
    if (stopped) return Promise.resolve([]);
    if (firing) {
      // A firing pass is under way: it looks once more before it ends.
      again = true;
      return firing;
    }
    firing = fireLoop().finally(() => {
      firing = null;
    }).then((fired) => {
      arm();
      return fired;
    });
    return firing;
  }

  return {
    schedule(kind, ref, dueAt, payload) {
      if (!TIMER_KINDS.includes(kind)) throw new Error(`There is no timer kind ${kind}.`);
      if (!ref) throw new Error("A timer needs a ref.");
      if (!Number.isFinite(dueAt)) throw new Error("A timer needs a due time.");
      const payloadJson = payload === undefined ? null : JSON.stringify(payload);
      const timer = inTransaction(db, () => {
        const existing = pendingOf(kind, ref);
        if (existing) {
          db.prepare("UPDATE timers SET due_at = ?, payload_json = ? WHERE id = ?").run(dueAt, payloadJson, existing.id);
          return get(existing.id)!;
        }
        const at = now();
        const id = ulid(at);
        db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at, payload_json) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
          .run(id, kind, ref, dueAt, at, payloadJson);
        return get(id)!;
      });
      // Inside a caller's transaction the row is not on disk yet; arming
      // reads it on this connection, which is what fires it.
      arm();
      return timer;
    },
    cancel(kind, ref) {
      const existing = pendingOf(kind, ref);
      if (!existing) return null;
      db.prepare("UPDATE timers SET state = 'cancelled' WHERE id = ? AND state = 'pending'").run(existing.id);
      arm();
      return get(existing.id);
    },
    pending(filter = {}) {
      const clauses = ["state = 'pending'"];
      const values: string[] = [];
      if (filter.kind) {
        clauses.push("kind = ?");
        values.push(filter.kind);
      }
      if (filter.ref) {
        clauses.push("ref = ?");
        values.push(filter.ref);
      }
      return (db.prepare(`SELECT * FROM timers WHERE ${clauses.join(" AND ")} ORDER BY due_at, id`).all(...values) as unknown as Row[]).map(toTimer);
    },
    history(kind, ref) {
      return (db.prepare("SELECT * FROM timers WHERE kind = ? AND ref = ? ORDER BY created_at, id").all(kind, ref) as unknown as Row[]).map(toTimer);
    },
    handle(kind, handler) {
      if (handlers.has(kind)) throw new Error(`Timers of kind ${kind} already have a handler.`);
      handlers.set(kind, handler);
      arm();
    },
    rest(kinds) {
      for (const kind of kinds) {
        handlers.delete(kind);
        resting.add(kind);
      }
      arm();
    },
    wake(kinds) {
      for (const kind of kinds) resting.delete(kind);
    },
    async start() {
      if (started || stopped) return;
      started = true;
      await ring();
    },
    fireDue,
    async catchUp() {
      if (started && !stopped) await ring();
    },
    stop() {
      stopped = true;
      if (armed !== null) alarm.clear(armed);
      armed = null;
    },
  };
}
