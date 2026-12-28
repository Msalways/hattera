// The store: hattera.db open for this server's life, with what is general
// about it: durable timers, the outbox, scheduled copies, the boot row, and
// the record of the programs Hattera starts, with the clean-up of those an
// earlier start left running.
// The server opens it at every start, whatever features.routingSpine says,
// and closes it at exit. The routing spine (routing/spine.ts) is given it and
// neither opens nor closes it, so currentStore() is not a sign that routing
// is on: that is currentRoutingSpine().
//
// A store that cannot be opened (made by a newer version, a failed migration,
// a full disk) never stops the server: currentStore() is null, storeFailure()
// says why, and nothing is kept in memory in its place. The next start tries
// again. One that cannot be read or written later on (a full disk) goes on:
// storeFailure() says why until it works again, and what needed it is tried
// again. Needs you shows either (needs-you/health.ts).
import { DATABASE_RETRY_MS, REAL_ALARM, SPINE_TIMER_KINDS, createTimerService, type Alarm, type TimerService } from "../routing/timers.ts";
import { createOutbox, type Outbox } from "../routing/outbox.ts";
import { createProcessRecorder, createProcessStore, type ProcessControl, type ProcessStore, type ProcessWatch, type SweepReport } from "../routing/processes.ts";
import { setCliProcessRecorder } from "../procs.ts";
import { BACKUP_KINDS, BACKUP_PERIOD_MS, backupsDir, nextBackupDue, pruneBackups, removeCutCopies, takeScheduledBackup, type BackupKind } from "./backup.ts";
import { pruneBoots } from "./boots.ts";
import { DAMAGED, isDamage } from "./damage.ts";
import { openHdb, type Hdb } from "./open.ts";
import { recordStoreNotOpened, recordStoreUse, resetStoreHealth } from "./store-health.ts";

export { onStoreFailureChanged, storeFailure, type StoreFailure } from "./store-health.ts";

export interface Store {
  readonly hdb: Hdb;
  readonly timers: TimerService;
  readonly outbox: Outbox;
  /** Every program Hattera starts through spawnCli, recorded while the store
   * is open. */
  readonly processes: ProcessStore;
  /** The clean-up of what an earlier start left running. */
  readonly sweep: SweepReport;
  /** Settles when it is done, and what ended programs had started was asked
   * about again. */
  readonly swept: Promise<void>;
  /** Tells `watch` how the record of processes goes; null: nobody listens. */
  watchProcesses(watch: ProcessWatch | null): void;
  /** Hourly copies are taken only while `working` answers true; until this is
   * called there are none. */
  hourlyCopiesWhile(working: () => boolean): void;
  /** Delivers what a stopped server left undelivered, then fires the due
   * timers and keeps them firing. Handlers are registered before it. */
  start(): Promise<void>;
}

/** How long a fired `backup` timer and an ended process of no run are kept,
 * for the durability report. */
const HISTORY_KEPT_MS = 90 * 86_400_000;

let current: Store | null = null;

/** Opens hattera.db, or throws and keeps the reason for storeFailure(). */
export function openStore(options: {
  dataDir: string;
  appVersion: string;
  now?: () => number;
  /** The timers' alarm; tests pass a test clock. */
  timerAlarm?: Alarm;
  /** How long an orphan of an earlier start gets before SIGKILL. */
  orphanGraceMs?: number;
  /** What the disk has free; tests pass their own. */
  freeBytes?: (dir: string) => number;
  /** How processes are looked at and ended; tests pass their own. */
  processControl?: ProcessControl;
}): Store {
  if (current) throw new Error("The store is already open.");
  const now = options.now ?? Date.now;
  const alarm = options.timerAlarm ?? REAL_ALARM;
  resetStoreHealth();
  let hdb: Hdb | null = null;
  // First, for the room they take.
  removeCutCopies(backupsDir(options.dataDir));
  try {
    // allowExtension: only for the sqlite-vec loadable the owner downloads
    // (K-16, knowledge/vector-index.ts); off until that one load call.
    hdb = openHdb({ dataDir: options.dataDir, appVersion: options.appVersion, now: () => new Date(now()), allowExtension: true, ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}) });
    try {
      pruneBoots(hdb.db, hdb.bootId);
    } catch (error) {
      // Rows too many are no reason to run without the store.
      console.error(`[store] old boots could not be removed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const timers = createTimerService(hdb, { now, alarm, database: (why) => void recordStoreUse("timers", why, now()) });
    const outbox = createOutbox(hdb, timers, { now });
    // Until the spine wakes them; the outbox takes its own with its first
    // handler.
    timers.rest([...SPINE_TIMER_KINDS, "outbox_retry"]);
    let working = () => false;
    const processes = createProcessStore(hdb, now, options.processControl);
    scheduleBackups(hdb, options.dataDir, timers, processes, now, () => working());
    let watch: ProcessWatch | null = null;
    const { db } = hdb;
    const sweep = processes.sweep(options.orphanGraceMs === undefined ? {} : { graceMs: options.orphanGraceMs });
    void sweep.looked?.then(() => saySwept(sweep));
    const swept = sweep.done.then(() => processes.settleTrees());
    setCliProcessRecorder(createProcessRecorder(processes, () => db.isOpen, {
      settled(operation, why) {
        recordStoreUse(operation, why, now());
        watch?.settled(operation, why);
      },
      exited: (id) => watch?.exited(id),
    }));
    const deliver = () => {
      if (!db.isOpen) return;
      try {
        const delivered = outbox.deliverAll();
        if (delivered) console.log(`[store] ${delivered} announcement(s) a stopped server did not deliver delivered now`);
        recordStoreUse("outbox", null, now());
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        if (recordStoreUse("outbox", why, now())) console.error(`[store] what a stopped server did not deliver could not be read, and is tried again: ${why}`);
        alarm.set(deliver, DATABASE_RETRY_MS);
      }
    };
    current = {
      hdb,
      timers,
      outbox,
      processes,
      sweep,
      swept,
      watchProcesses(next) {
        watch = next;
      },
      hourlyCopiesWhile(answer) {
        working = answer;
      },
      async start() {
        deliver();
        await timers.start();
      },
    };
    return current;
  } catch (error) {
    recordStoreNotOpened(error, now());
    if (hdb) closeHdb(hdb);
    throw error;
  }
}

/** The open store, or null when it did not open. */
export function currentStore(): Store | null {
  return current;
}

/** Stops the timers and closes hattera.db. Never throws: an exit goes on. */
export function closeStore(): void {
  const store = current;
  current = null;
  resetStoreHealth();
  if (!store) return;
  store.timers.stop();
  closeHdb(store.hdb);
}

function closeHdb(hdb: Hdb): void {
  try {
    hdb.close();
  } catch (error) {
    console.error(`[store] hattera.db was not closed cleanly: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** What the clean-up did, and what it left alone. */
function saySwept({ reaped, gone, left }: SweepReport): void {
  if (reaped.length || gone.length) console.log(`[processes] ${reaped.length} engine process(es) left running by an earlier start stopped; ${gone.length} already gone`);
  for (const { row, why } of left) console.log(`[processes] process ${row.pid} of an earlier start left alone: ${why}`);
}

/** Scheduled copies of hattera.db (P2-15): one durable timer per kind, each
 * setting its next one. A copy that fails is said, and tried again within
 * the hour until there is one. */
function scheduleBackups(hdb: Hdb, dataDir: string, timers: TimerService, processes: ProcessStore, now: () => number, working: () => boolean): void {
  timers.handle("backup", (timer) => {
    const kind = timer.ref as BackupKind;
    if (!BACKUP_KINDS.includes(kind)) throw new Error(`there is no backup kind ${timer.ref}`);
    const at = now();
    let next = nextBackupDue(kind, timer.dueAt, at);
    try {
      if (kind !== "hourly" || working()) {
        pruneBackups(dataDir, kind, takeScheduledBackup(hdb.db, dataDir, kind, at));
      }
      recordStoreUse(`${kind} copy`, null, at);
    } catch (error) {
      const why = isDamage(error) ? DAMAGED : `No copy of hattera.db could be made: ${error instanceof Error ? error.message : String(error)}`;
      if (recordStoreUse(`${kind} copy`, why, at)) console.error(`[store] the ${kind} copy failed and is tried again every hour: ${why}`);
      next = Math.min(next, at + BACKUP_PERIOD_MS.hourly);
    }
    timers.schedule("backup", kind, next);
    // One row an hour and one for each program started, on every install.
    processes.prune(at - HISTORY_KEPT_MS);
    hdb.db.prepare("DELETE FROM timers WHERE kind = 'backup' AND state = 'fired' AND fired_at < ?").run(at - HISTORY_KEPT_MS);
  });
  for (const kind of BACKUP_KINDS) {
    if (!timers.pending({ kind: "backup", ref: kind }).length) timers.schedule("backup", kind, now() + BACKUP_PERIOD_MS[kind]);
  }
}
