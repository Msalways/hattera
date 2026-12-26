// Who made each commit of a work copy, and which commits a piece of work is
// (server/workspaces/commit-makers.ts). Both who may review work and who is
// credited for it are read from these (server/routing/makers.ts).
//
// - `writer_changes`: each time who writes in a work copy changed, written in
//   the transaction that changed it: who writes from then on, the head as last
//   recorded, and when. What a reading needs, so that one a stop or a crash
//   cut short is owed, and done at the next start.
// - `copy_heads`: a work copy as Hattera read it each time who may write in
//   it changed: the commit it was at, the default branch's and its
//   upstream's then, what was uncommitted (a hash) and by whom, and
//   who writes there from now on. `covers` is the newest change it knew of;
//   later ones are owed a reading. A
//   null `head_sha` is a reading that failed: whoever wrote before it and
//   after it may both have made what the next one finds.
// - `project_heads`: every commit that stood at a ref or a work copy of the
//   project at some reading, with the first such reading: what was there
//   before somebody began is not theirs.
// - `commit_makers`: the commits that came into a work copy while somebody
//   held it, each with that holder (`run:<id>`, `owner`, `merge` for
//   Hattera's own merges, `unknown` where somebody else may have made it).
//   `began` and `seen` are the two readings it came in between. `patch` is
//   git's patch id, by which a copy of a commit is known.
// - `work_ranges`: the commits of a piece of work: a run's result as it was
//   stamped (the run's id), or what a review group's review covers (the
//   chain's id).
//
// Nothing is filled in for the time before this: a commit with no row here
// was made by nobody Hattera knows.
//
// Number 0105: 0102 to 0104 belong to another change.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

export const migration0105CommitMakers: HdbMigration = {
  number: 105,
  name: "0105_commit_makers",
  sql: `
    CREATE TABLE writer_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      writers_json TEXT NOT NULL CHECK (json_valid(writers_json)),
      head_sha TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX writer_changes_workspace ON writer_changes(workspace_id, id);
    ${appendOnlySql("writer_changes")}
    CREATE TABLE copy_heads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      head_sha TEXT,
      default_shas_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(default_shas_json)),
      uncommitted TEXT,
      left_by_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(left_by_json)),
      writers_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(writers_json)),
      covers INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX copy_heads_workspace ON copy_heads(workspace_id, id);
    ${appendOnlySql("copy_heads")}
    CREATE TABLE project_heads (
      project_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      sha TEXT NOT NULL,
      seen INTEGER NOT NULL REFERENCES copy_heads(id),
      PRIMARY KEY (project_id, component_id, sha)
    ) STRICT;
    ${appendOnlySql("project_heads")}
    CREATE TABLE commit_makers (
      sha TEXT NOT NULL,
      maker TEXT NOT NULL CHECK (maker IN ('owner', 'merge', 'unknown') OR maker LIKE 'run:_%'),
      workspace_id TEXT NOT NULL,
      patch TEXT,
      began INTEGER NOT NULL,
      seen INTEGER NOT NULL REFERENCES copy_heads(id),
      PRIMARY KEY (sha, maker)
    ) STRICT;
    CREATE INDEX commit_makers_patch ON commit_makers(patch) WHERE patch IS NOT NULL;
    ${appendOnlySql("commit_makers")}
    CREATE TABLE work_ranges (
      work_id TEXT PRIMARY KEY,
      base_sha TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      commits_json TEXT NOT NULL CHECK (json_valid(commits_json) AND json_type(commits_json) = 'array'),
      created_at INTEGER NOT NULL
    ) STRICT;
  `,
};
