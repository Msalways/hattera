// K-09: which knowledge scopes each role may search or has pinned, for an
// owner-only audience and for one that holds anyone else (rnd/knowledge-and-
// store.md 3.4, the scope matrix), and the audience each run was created
// with.
//
// role_knowledge_scopes: one row per role, audience and scope pattern. A
// pattern is an exact scope, a `<kind>:*` prefix, or one with a placeholder
// the reader fills from the run: `{run}` (the run's id), `{role}` (its
// role), `{project}` (its project; no row when it has none) and `{peer}`
// (each tailnet peer in its audience). `pinned` scopes are also searchable.
// The rows are owner-editable data; server/knowledge/audience.ts still
// refuses personal and legacy scopes to any audience that is not exactly
// the owner, whatever a row says.
//
// The seed (3.4, with the approved defaults): the lead in the owner's 1:1
// lane pins personal and work preferences and searches projects, peers'
// scopes (design question 5: the owner may read them) and legacy notes
// (search only); the lead with a peer pins work preferences (served only
// when the owner widened their audience) and searches projects and that
// peer's scope, never personal or legacy; dev roles search work
// preferences, their project and their role, never personal; personal
// roles (the general bot) pin personal and work preferences for the owner
// and search their role. Every role sees its own run.
//
// run_audience: the principals who see what a run is given, written with
// the run and never changed (a child run inherits its parent's).
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

type Row = readonly [role: string, audience: "owner" | "peer", pattern: string, mode: "pinned" | "searchable"];

const DEV_ROLES = ["planner", "builder", "designer", "verifier", "mechanical"] as const;
const PERSONAL_ROLES = ["general"] as const;

const SEED: readonly Row[] = [
  ["lead", "owner", "personal:owner", "pinned"],
  ["lead", "owner", "work_prefs:owner", "pinned"],
  ["lead", "owner", "project:*", "searchable"],
  ["lead", "owner", "peer:*", "searchable"],
  ["lead", "owner", "legacy:*", "searchable"],
  ["lead", "owner", "run:{run}", "searchable"],
  ["lead", "peer", "work_prefs:owner", "pinned"],
  ["lead", "peer", "project:*", "searchable"],
  ["lead", "peer", "peer:{peer}", "searchable"],
  ["lead", "peer", "run:{run}", "searchable"],
  ...DEV_ROLES.flatMap((role) => (["owner", "peer"] as const).flatMap((audience): Row[] => [
    [role, audience, "work_prefs:owner", "searchable"],
    [role, audience, "project:{project}", "searchable"],
    [role, audience, "role:{role}", "searchable"],
    [role, audience, "run:{run}", "searchable"],
  ])),
  ...PERSONAL_ROLES.flatMap((role): Row[] => [
    [role, "owner", "personal:owner", "pinned"],
    [role, "owner", "work_prefs:owner", "pinned"],
    [role, "owner", "role:{role}", "searchable"],
    [role, "owner", "run:{run}", "searchable"],
    [role, "peer", "work_prefs:owner", "searchable"],
    [role, "peer", "role:{role}", "searchable"],
    [role, "peer", "run:{run}", "searchable"],
  ]),
];

function seed(db: DatabaseSync): void {
  const insert = db.prepare("INSERT INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source) VALUES (?, ?, ?, ?, 'seed')");
  for (const row of SEED) insert.run(...row);
}

export const migration0053ScopeRecipes: HdbMigration = {
  number: 53,
  name: "0053_scope_recipes",
  sql: `
    CREATE TABLE role_knowledge_scopes (
      role_id TEXT NOT NULL CHECK (length(role_id) > 0),
      audience TEXT NOT NULL CHECK (audience IN ('owner', 'peer')),
      scope_pattern TEXT NOT NULL CHECK (scope_pattern GLOB '[a-z]*:?*'),
      mode TEXT NOT NULL CHECK (mode IN ('pinned', 'searchable')),
      source TEXT NOT NULL CHECK (source IN ('seed', 'owner')),
      PRIMARY KEY (role_id, audience, scope_pattern)
    ) STRICT;
    CREATE TABLE run_audience (
      run_id TEXT NOT NULL REFERENCES runs(id),
      principal TEXT NOT NULL CHECK (length(principal) > 0),
      PRIMARY KEY (run_id, principal)
    ) STRICT;
    ${appendOnlySql("run_audience")}
  `,
  data: seed,
};
