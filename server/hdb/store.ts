// The store: hattera.db open for this server's life, with what is general
// about it: durable timers, the outbox, scheduled copies and the boot row.
// The server opens it at every start, whatever features.routingSpine says,
// and closes it at exit. The routing spine (routing/spine.ts) is given it and
// neither opens nor closes it, so currentStore() is not a sign that routing
// is on: that is currentRoutingSpine().
//
// A store that cannot be opened (made by a newer version, a failed migration,
// a full disk) never stops the server: currentStore() is null, storeFailure()
// says why, and nothing is kept in memory in its place. The next start tries
// again.
import { SPINE_TIMER_KINDS, createTimerService, type Alarm, type TimerService } from "../routing/timers.ts";
import { createOutbox, type Outbox } from "../routing/outbox.ts";
import { BACKUP_KINDS, BACKUP_PERIOD_MS, nextBackupDue, pruneBackups, takeScheduledBackup, type BackupKind } from "./backup.ts";
import { pruneBoots } from "./boots.ts";
import { openHdb, type Hdb } from "./open.ts";

export interface Store {
  readonly hdb: Hdb;
  readonly timers: TimerService;
  readonly outbox: Outbox;
  /** Hourly copies are taken only while `working` answers true; until this is
   * called there are none. */
  hourlyCopiesWhile(working: () => boolean): void;
  /** Delivers what a stopped server left undelivered, then fires the due
   * timers and keeps them firing. Handlers are registered before it. */
  start(): Promise<void>;
}

export interface StoreFailure {
  error: unknown;
  at: number;
}

/** How long a fired `backup` timer is kept, for the durability report. */
const FIRED_BACKUPS_KEPT_MS = 90 * 86_400_000;

let current: Store | null = null;
let failure: StoreFailure | null = null;

/** Opens hattera.db, or throws and keeps the reason for storeFailure(). */
export function openStore(options: {
  dataDir: string;
  appVersion: string;
  now?: () => number;
  /** The timers' alarm; tests pass a test clock. */
  timerAlarm?: Alarm;
}): Store {
  if (current) throw new Error("The store is already open.");
  const now = options.now ?? Date.now;
  failure = null;
  let hdb: Hdb | null = null;
  try {
    // allowExtension: only for the sqlite-vec loadable the owner downloads
    // (K-16, knowledge/vector-index.ts); off until that one load call.
    hdb = openHdb({ dataDir: options.dataDir, appVersion: options.appVersion, now: () => new Date(now()), allowExtension: true });
    try {
      pruneBoots(hdb.db, hdb.bootId);
    } catch (error) {
      // Rows too many are no reason to run without the store.
      console.error(`[store] old boots could not be removed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const timers = createTimerService(hdb, { now, ...(options.timerAlarm ? { alarm: options.timerAlarm } : {}) });
    const outbox = createOutbox(hdb, timers, { now });
    // Until the spine wakes them; the outbox takes its own with its first
    // handler.
    timers.rest([...SPINE_TIMER_KINDS, "outbox_retry"]);
    let working = () => false;
    scheduleBackups(hdb, options.dataDir, timers, now, () => working());
    current = {
      hdb,
      timers,
      outbox,
      hourlyCopiesWhile(answer) {
        working = answer;
      },
      async start() {
        const delivered = outbox.deliverAll();
        if (delivered) console.log(`[store] ${delivered} announcement(s) a stopped server did not deliver delivered now`);
        await timers.start();
      },
    };
    return current;
  } catch (error) {
    failure = { error, at: now() };
    if (hdb) closeHdb(hdb);
    throw error;
  }
}

/** The open store, or null when it did not open. */
export function currentStore(): Store | null {
  return current;
}

/** Why the last openStore did not open it, or null. */
export function storeFailure(): StoreFailure | null {
  return failure;
}

/** Stops the timers and closes hattera.db. Never throws: an exit goes on. */
export function closeStore(): void {
  const store = current;
  current = null;
  failure = null;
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

/** Scheduled copies of hattera.db (P2-15): one durable timer per kind, each
 * setting its next one. A copy that fails is reported; the next one is still
 * set. */
function scheduleBackups(hdb: Hdb, dataDir: string, timers: TimerService, now: () => number, working: () => boolean): void {
  timers.handle("backup", (timer) => {
    const kind = timer.ref as BackupKind;
    if (!BACKUP_KINDS.includes(kind)) throw new Error(`there is no backup kind ${timer.ref}`);
    const at = now();
    try {
      if (kind !== "hourly" || working()) {
        takeScheduledBackup(hdb.db, dataDir, kind, at);
        pruneBackups(dataDir);
      }
      // One row an hour, on every install.
      hdb.db.prepare("DELETE FROM timers WHERE kind = 'backup' AND state = 'fired' AND fired_at < ?").run(at - FIRED_BACKUPS_KEPT_MS);
    } finally {
      timers.schedule("backup", kind, nextBackupDue(kind, timer.dueAt, at));
    }
  });
  for (const kind of BACKUP_KINDS) {
    if (!timers.pending({ kind: "backup", ref: kind }).length) timers.schedule("backup", kind, now() + BACKUP_PERIOD_MS[kind]);
  }
}
