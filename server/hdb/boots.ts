// The boot log (P1-01): one row per start. Who reads it, and how far back:
// - the reconciler, for whether the boot a cut run last ran in ended cleanly
//   (routing/reconcile.ts): any boot a run still names;
// - the routing report, for the boot routing first ran in (below);
// - foreign keys: runs, their transitions, turns and processes name the boot
//   they were written in, and such a row cannot go before them.
// So these stay for as long as they are named, with the newest BOOTS_KEPT to
// look back on; the rest goes when the store opens (store.ts).
import type { DatabaseSync } from "node:sqlite";

import { SPINE_TIMER_KINDS } from "../routing/timers.ts";

export const BOOTS_KEPT = 100;
/** At most so many go at one start, oldest first: for each, SQLite looks
 * through every run for its id. A start adds one, so the rest follows. */
export const BOOTS_PER_START = 20;

export interface BootRow {
  id: string;
  startedAt: number;
}

/** The boot in which the routing spine wrote its first record. hattera.db
 * opens on every install, so its own first boot can be long before routing
 * was switched on. */
export function firstSpineBoot(db: DatabaseSync): BootRow | null {
  // A hattera.db from before 0061 has no timers.
  const timers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'timers'").get() !== undefined;
  const { first } = db.prepare(`SELECT min(at) AS first FROM (
    SELECT min(created_at) AS at FROM runs UNION ALL SELECT min(at) FROM model_changes UNION ALL SELECT min(added_at) FROM pool_entries
    ${timers ? `UNION ALL SELECT min(created_at) FROM timers WHERE kind IN (${SPINE_TIMER_KINDS.map((kind) => `'${kind}'`).join(", ")})` : ""})`).get() as { first: number | null };
  if (first === null) return null;
  // A record from before every boot (the clock was set back) counts as the
  // first one's.
  const row = (db.prepare("SELECT id, started_at FROM boots WHERE started_at <= ? ORDER BY started_at DESC, id DESC LIMIT 1").get(first)
    ?? db.prepare("SELECT id, started_at FROM boots ORDER BY started_at, id LIMIT 1").get()) as { id: string; started_at: number } | undefined;
  return row ? { id: row.id, startedAt: Number(row.started_at) } : null;
}

/** Removes the oldest boots nobody reads any more; `bootId` is this start's
 * own. Returns how many. */
export function pruneBoots(db: DatabaseSync, bootId: string, keep = BOOTS_KEPT): number {
  const { n } = db.prepare("SELECT count(*) AS n FROM boots").get() as { n: number };
  if (n <= keep) return 0;
  // From the schema, never a hand list: a table added later counts too.
  const naming = db.prepare(`SELECT m.name AS "table", f."from" AS "column" FROM sqlite_schema m, pragma_foreign_key_list(m.name) f
    WHERE m.type = 'table' AND f."table" = 'boots'`).all() as { table: string; column: string }[];
  const unnamed = naming.map(({ table, column }) => ` AND id NOT IN (SELECT "${column}" FROM "${table}" WHERE "${column}" IS NOT NULL)`).join("");
  return Number(db.prepare(`DELETE FROM boots WHERE id IN (SELECT id FROM boots WHERE id <> ? AND id <> ?
    AND id NOT IN (SELECT id FROM boots ORDER BY started_at DESC, id DESC LIMIT ?)${unnamed}
    ORDER BY started_at, id LIMIT ?)`).run(bootId, firstSpineBoot(db)?.id ?? bootId, keep, BOOTS_PER_START).changes);
}
