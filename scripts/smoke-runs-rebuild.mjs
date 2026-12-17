// SP-5 smoke: the SQLite behaviour hattera.db's table rebuilds rely on
// (rnd/spikes/SP-5-runs-rebuild.md), checked on the runtime that runs it.
//
//   node scripts/smoke-runs-rebuild.mjs
//   ELECTRON_RUN_AS_NODE=1 electron scripts/smoke-runs-rebuild.mjs
//
// The migration runner holds one transaction with foreign keys on, and
// PRAGMA foreign_keys cannot change inside a transaction. A table other
// tables point at (runs) is rebuilt there with defer_foreign_keys on, by
// copying it aside, dropping it, creating the new table under the same
// name, and inserting the rows back: each reinserted parent clears the
// deferred violations its drop counted. The documented "create new, copy,
// drop old, rename new" order does not work in that setting, because a
// rename never clears them. This script proves all of that on a throwaway
// in-memory schema shaped like runs: a self-reference, a child table, an
// append-only trigger, a trigger on the rebuilt table, and a CHECK to widen.
// It needs no repository code, so Electron's Node can run it as is.
import { DatabaseSync } from "node:sqlite";

const runtime = process.versions.electron ? `Electron ${process.versions.electron} (Node ${process.versions.node})` : `Node ${process.versions.node}`;
const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(name);
}

const OLD = `
  CREATE TABLE boots (id TEXT PRIMARY KEY) STRICT;
  CREATE TABLE p (
    id TEXT PRIMARY KEY,
    parent TEXT REFERENCES p(id),
    status TEXT NOT NULL CHECK (status IN ('a', 'b')),
    boot_id TEXT NOT NULL REFERENCES boots(id)
  ) STRICT;
  CREATE INDEX p_parent ON p(parent);
  CREATE TABLE c (id INTEGER PRIMARY KEY, p_id TEXT NOT NULL REFERENCES p(id)) STRICT;
  CREATE TRIGGER c_no_delete BEFORE DELETE ON c BEGIN SELECT RAISE(ABORT, 'c is append-only'); END;
  CREATE TABLE seen (p_id TEXT PRIMARY KEY) STRICT;
  CREATE TRIGGER p_seen AFTER UPDATE OF status ON p BEGIN INSERT OR IGNORE INTO seen VALUES (NEW.id); END;
  INSERT INTO boots VALUES ('boot1');
  INSERT INTO p VALUES ('1', NULL, 'a', 'boot1'), ('2', '1', 'b', 'boot1'), ('3', '2', 'a', 'boot1');
  INSERT INTO c (p_id) VALUES ('1'), ('2'), ('3'), ('3');
`;
const NEW_TABLE = `
  CREATE TABLE p (
    id TEXT PRIMARY KEY,
    parent TEXT REFERENCES p(id),
    status TEXT NOT NULL CHECK (status IN ('a', 'b', 'c')),
    boot_id TEXT NOT NULL REFERENCES boots(id),
    extra TEXT NOT NULL DEFAULT 'x'
  ) STRICT;
`;
const RECREATE = `
  CREATE INDEX p_parent ON p(parent);
  CREATE TRIGGER p_seen AFTER UPDATE OF status ON p BEGIN INSERT OR IGNORE INTO seen VALUES (NEW.id); END;
`;
const REBUILD = (filter = "") => `
  PRAGMA defer_foreign_keys = ON;
  CREATE TEMP TABLE p_copy AS SELECT id, parent, status, boot_id FROM p;
  DROP TABLE p;
  ${NEW_TABLE}
  INSERT INTO p (id, parent, status, boot_id) SELECT id, parent, status, boot_id FROM temp.p_copy ${filter} ORDER BY id;
  DROP TABLE temp.p_copy;
  ${RECREATE}
`;

function fresh() {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  db.exec(OLD);
  return db;
}
/** Runs `sql` in BEGIN IMMEDIATE ... COMMIT; returns null or the error. */
function attempt(db, sql) {
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec(sql);
    db.exec("COMMIT");
    return null;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    return error;
  }
}
const rows = (db, sql) => JSON.stringify(db.prepare(sql).all());

console.log(`SP-5 rebuild smoke on ${runtime}, SQLite ${fresh().prepare("SELECT sqlite_version() AS v").get().v}`);

{
  const db = fresh();
  db.exec("BEGIN");
  db.exec("PRAGMA foreign_keys = OFF");
  check("foreign_keys cannot be turned off inside a transaction", Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys) === 1);
  db.exec("ROLLBACK");
}
{
  const db = fresh();
  const error = attempt(db, `
    CREATE TEMP TABLE p_copy AS SELECT * FROM p; DROP TABLE p; ${NEW_TABLE}
    INSERT INTO p (id, parent, status, boot_id) SELECT * FROM temp.p_copy;`);
  check("without defer_foreign_keys the drop fails", /FOREIGN KEY/.test(String(error?.message)), String(error?.message));
}
{
  const db = fresh();
  const error = attempt(db, `
    PRAGMA defer_foreign_keys = ON;
    ${NEW_TABLE.replace("CREATE TABLE p (", "CREATE TABLE p_new (")}
    INSERT INTO p_new (id, parent, status, boot_id) SELECT id, parent, status, boot_id FROM p;
    DROP TABLE p; ALTER TABLE p_new RENAME TO p;`);
  check("create-copy-drop-rename fails at commit under defer_foreign_keys", /FOREIGN KEY/.test(String(error?.message)), String(error?.message));
  check("and leaves the old table", rows(db, "SELECT status FROM p ORDER BY id") === '[{"status":"a"},{"status":"b"},{"status":"a"}]');
}
{
  const db = fresh();
  const children = rows(db, "SELECT * FROM c ORDER BY id");
  const parents = rows(db, "SELECT id, parent, status, boot_id FROM p ORDER BY id");
  const error = attempt(db, REBUILD());
  check("copy-drop-create-reinsert commits under defer_foreign_keys", error === null, String(error?.message ?? ""));
  check("rows of the rebuilt table are unchanged", rows(db, "SELECT id, parent, status, boot_id FROM p ORDER BY id") === parents);
  check("child rows are unchanged", rows(db, "SELECT * FROM c ORDER BY id") === children);
  check("foreign_key_check is empty", db.prepare("PRAGMA foreign_key_check").all().length === 0);
  check("integrity_check is ok", db.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
  check("defer_foreign_keys resets at commit", Number(db.prepare("PRAGMA defer_foreign_keys").get().defer_foreign_keys) === 0);
  check("the child table still points at the rebuilt table", rows(db, "SELECT \"table\" FROM pragma_foreign_key_list('c')") === '[{"table":"p"}]');
  check("no temporary copy is left", db.prepare("SELECT count(*) AS n FROM temp.sqlite_schema").get().n === 0);
  db.prepare("UPDATE p SET status = 'c' WHERE id = '1'").run();
  check("the widened CHECK accepts the new value", db.prepare("SELECT status FROM p WHERE id = '1'").get().status === "c");
  check("a trigger recreated on the rebuilt table fires", db.prepare("SELECT count(*) AS n FROM seen").get().n === 1);
  let refused = false;
  try {
    db.prepare("UPDATE p SET status = 'z' WHERE id = '1'").run();
  } catch {
    refused = true;
  }
  check("an unknown value is still refused", refused);
  let appendOnly = false;
  try {
    db.prepare("DELETE FROM c WHERE id = 1").run();
  } catch (error2) {
    appendOnly = /append-only/.test(String(error2?.message));
  }
  check("a trigger on a child table survives", appendOnly);
}
{
  const db = fresh();
  const error = attempt(db, REBUILD("WHERE id != '1'"));
  check("a rebuild that loses a referenced row is refused at commit", /FOREIGN KEY/.test(String(error?.message)), String(error?.message));
  check("and the refusal rolls back to the old table", rows(db, "SELECT count(*) AS n FROM p") === '[{"n":3}]' && db.prepare("SELECT count(*) AS n FROM pragma_table_info('p') WHERE name = 'extra'").get().n === 0);
}
{
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  db.exec(OLD.replace("REFERENCES p(id)) STRICT;\n  CREATE TRIGGER c_no_delete", "REFERENCES p(id) ON DELETE CASCADE) STRICT;\n  CREATE TRIGGER c_no_delete_x"));
  db.exec("DROP TRIGGER c_no_delete_x");
  attempt(db, REBUILD());
  check("an ON DELETE CASCADE child loses its rows in the drop (why the rebuild must refuse such references)", db.prepare("SELECT count(*) AS n FROM c").get().n === 0);
}

if (failures.length) {
  console.error(`SP-5 rebuild smoke failed on ${runtime}: ${failures.join("; ")}`);
  process.exit(1);
}
console.log(`SP-5 rebuild smoke passed on ${runtime}.`);
