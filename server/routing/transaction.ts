// One write transaction for the routing stores in hattera.db.
import type { DatabaseSync } from "node:sqlite";

/** Work to do once the open transaction commits, per database. A rollback
 * drops it: what it would announce never happened. */
const committed = new WeakMap<DatabaseSync, Array<() => void>>();

/** Runs `work` in one write transaction, or inside the caller's. */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) return work();
  db.exec("BEGIN IMMEDIATE");
  let result: T;
  try {
    result = work();
    db.exec("COMMIT");
  } catch (error) {
    committed.delete(db);
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
  const after = committed.get(db);
  committed.delete(db);
  for (const task of after ?? []) runTask(task);
  return result;
}

/** A task's failure is logged: the transaction it follows has committed. */
function runTask(task: () => void): void {
  try {
    task();
  } catch (error) {
    console.error(`[routing-spine] an after-commit task failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Runs `task` once the transaction open on `db` commits, in the order such
 * tasks were added, or now when none is open. For announcements of what a
 * transaction wrote (a live frame), so nothing is told before it is on disk
 * and nothing rolled back is told at all. Every write transaction on the
 * routing stores starts in inTransaction, which runs or drops these. */
export function afterCommit(db: DatabaseSync, task: () => void): void {
  if (!db.isTransaction) {
    runTask(task);
    return;
  }
  const queue = committed.get(db);
  if (queue) queue.push(task);
  else committed.set(db, [task]);
}
