// A waiting check proposal whose every command its component has by now has
// nothing left to decide. It is closed as `covered`: neither the owner's
// approval nor a dismissal. The project store does so with the write that
// saves the commands (server/workspaces/projects.ts writeCommands); this
// adds the status and closes the ones an earlier version left waiting.
// SQLite cannot change a CHECK, so the table is made again, its rows in the
// order they were written.
//
// Number 0096: after 0095.
import type { HdbMigration } from "../migrate.ts";

export const migration0096CoveredProposals: HdbMigration = {
  number: 96,
  name: "0096_covered_proposals",
  sql: `
    CREATE TABLE check_proposals_next (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      commands_json TEXT NOT NULL CHECK (json_valid(commands_json) AND json_type(commands_json) = 'array' AND json_array_length(commands_json) > 0),
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed', 'covered')),
      decided_at INTEGER,
      CHECK ((status = 'pending') = (decided_at IS NULL)),
      FOREIGN KEY (project_id, component_id) REFERENCES project_components(project_id, component_id) ON DELETE CASCADE
    ) STRICT;
    INSERT INTO check_proposals_next (id, project_id, component_id, run_id, bot_id, commands_json, created_at, status, decided_at)
      SELECT id, project_id, component_id, run_id, bot_id, commands_json, created_at, status, decided_at FROM check_proposals ORDER BY rowid;
    DROP TABLE check_proposals;
    ALTER TABLE check_proposals_next RENAME TO check_proposals;
    CREATE INDEX check_proposals_pending ON check_proposals(project_id, component_id) WHERE status = 'pending';
    UPDATE check_proposals SET status = 'covered', decided_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
      WHERE status = 'pending' AND NOT EXISTS (
        SELECT 1 FROM json_each(check_proposals.commands_json) proposed WHERE NOT EXISTS (
          SELECT 1 FROM project_components c, json_each(c.commands_json) saved
          WHERE c.project_id = check_proposals.project_id AND c.component_id = check_proposals.component_id
            AND json_extract(saved.value, '$.kind') = json_extract(proposed.value, '$.kind')
            AND json_extract(saved.value, '$.cwdRel') = json_extract(proposed.value, '$.cwdRel')
            AND json_extract(saved.value, '$.cmd') = json_extract(proposed.value, '$.cmd')));
  `,
};
