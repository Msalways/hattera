// SQL helpers for hattera.db migrations, and for reading a database that may
// be from before one.
import type { DatabaseSync } from "node:sqlite";

const TABLE_NAME = /^[a-z_][a-z0-9_]*$/;

/** SQL that makes a table append-only: UPDATE and DELETE raise
 * `<table> is append-only`. Put it in the migration that creates the table.
 * The abort fails only that statement; a caller's transaction stays open. */
export function appendOnlySql(table: string): string {
  if (!TABLE_NAME.test(table)) throw new Error(`appendOnlySql: invalid table name ${JSON.stringify(table)}`);
  return `
    CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
  `;
}

/** Which of these tables the database has. */
export const tablesOf = (db: DatabaseSync, names: readonly string[]): Set<string> =>
  new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => "?").join(", ")})`).all(...names) as Array<{ name: string }>).map((row) => row.name));
export const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
  db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
