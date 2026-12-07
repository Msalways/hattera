// One write transaction for the routing stores in hattera.db.
import type { DatabaseSync } from "node:sqlite";

/** Runs `work` in one write transaction, or inside the caller's. */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) return work();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
