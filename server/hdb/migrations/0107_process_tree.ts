// Whether what a process started is known to have ended with it. On Windows
// no process group holds it together (server/process-tree.ts), so a row that
// has ended can have left something behind that nobody can name:
// `tree_unknown` is 1 then. Rows before this one said nothing about it.
import type { HdbMigration } from "../migrate.ts";

export const migration0107ProcessTree: HdbMigration = {
  number: 107,
  name: "0107_process_tree",
  sql: `
    ALTER TABLE run_processes ADD COLUMN tree_unknown INTEGER NOT NULL DEFAULT 0
      CHECK (tree_unknown = 0 OR (tree_unknown = 1 AND state != 'live'));
  `,
};
