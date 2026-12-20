// Check commands a delegated worker proposes for a component that has none
// (propose_checks). `integrate` merged into such a component unchecked, and
// the lead then ran the tests itself and had QA run them again; the worker
// that just ran a command that checks its work is the one who knows it.
//
// A proposal is only stored: nothing in it ever runs. run_checks still runs
// the project record's own argument lists, so a proposed command reaches
// them only when the owner approves it, through the project store's edit.
// `commands_json` holds {kind, cmd, cwdRel, why} per command, as the
// project store checks commands; `status` goes from pending to approved or
// dismissed once, with `decided_at`. The run is kept by id only: a proposal
// outlives the run's record. A removed component takes its proposals.
//
// Number 0080: after 0079.
import type { HdbMigration } from "../migrate.ts";

export const migration0080CheckProposals: HdbMigration = {
  number: 80,
  name: "0080_check_proposals",
  sql: `
    CREATE TABLE check_proposals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      commands_json TEXT NOT NULL CHECK (json_valid(commands_json) AND json_type(commands_json) = 'array' AND json_array_length(commands_json) > 0),
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
      decided_at INTEGER,
      CHECK ((status = 'pending') = (decided_at IS NULL)),
      FOREIGN KEY (project_id, component_id) REFERENCES project_components(project_id, component_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX check_proposals_pending ON check_proposals(project_id, component_id) WHERE status = 'pending';
  `,
};
