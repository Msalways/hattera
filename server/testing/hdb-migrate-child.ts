// Child process for the hattera.db kill test (server/hdb/hdb.test.ts).
//
//   node --experimental-strip-types hdb-migrate-child.ts <dataDir> <upTo>
//
// Opens <dataDir>/hattera.db with the real meta migration plus two fake ones,
// up to migration <upTo>. Migration 3 writes enough rows to take a while and
// reports "migrating" (synchronously, so a parent can kill it mid-step).
import { writeSync } from "node:fs";

import { openHdb } from "../hdb/open.ts";
import type { HdbMigration } from "../hdb/migrate.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";

const [dataDir, upTo] = process.argv.slice(2);
if (!dataDir || !upTo) throw new Error("usage: hdb-migrate-child.ts <dataDir> <upTo>");

const meta = HDB_MIGRATIONS.find((migration) => migration.number === 1);
if (!meta) throw new Error("the meta migration is missing");

const migrations: HdbMigration[] = [
  meta,
  { number: 2, name: "0002_kill_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;" },
  {
    number: 3,
    name: "0003_kill_bulk",
    sql: "CREATE TABLE bulk (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;",
    data: (db) => {
      writeSync(1, "migrating\n");
      const insert = db.prepare("INSERT INTO bulk (text) VALUES (?)");
      for (let index = 0; index < 150_000; index += 1) insert.run(`row ${index} ${"x".repeat(40)}`);
    },
  },
];

const hdb = openHdb({ dataDir, appVersion: "0.0.0-kill-test", migrations: migrations.slice(0, Number(upTo)) });
hdb.close();
