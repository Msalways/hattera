// P2-17: the project record and the per-machine path registry.
//
// A project has components; each component is one git repository, named by
// its git dir (`.git`, or `.pgit` in the owner's repos), with its default
// and integration branches, the commands Hattera may run in it, and the
// commit identity Hattera's own commits and the engines in its workspaces
// use (rnd/spikes/SP-6-workspaces.md: the owner's repos hold no identity, so
// git would fall back to the global one).
//
// Invariant 10: no absolute host path in a record. Only path_registry holds
// one, per place (`host` today), so the same project resolves on another
// machine through that machine's own row. Command folders are relative to
// the component's root.
//
// Number 0067: lane W's range (rnd/finish-plan.md section 3.5).
import type { HdbMigration } from "../migrate.ts";

export const migration0067Projects: HdbMigration = {
  number: 67,
  name: "0067_projects",
  sql: `
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE project_components (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      component_id TEXT NOT NULL CHECK (component_id GLOB '[a-z]*' AND component_id NOT GLOB '*[^a-z0-9_-]*'),
      git_dir_name TEXT NOT NULL CHECK (git_dir_name GLOB '.?*' AND git_dir_name NOT GLOB '*[/\\]*' AND git_dir_name NOT IN ('.', '..')),
      default_branch TEXT NOT NULL CHECK (length(default_branch) > 0),
      integration_branch TEXT CHECK (integration_branch IS NULL OR length(integration_branch) > 0),
      commands_json TEXT NOT NULL CHECK (json_valid(commands_json) AND json_type(commands_json) = 'array'),
      commit_name TEXT,
      commit_email TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, component_id),
      CHECK ((commit_name IS NULL) = (commit_email IS NULL))
    ) STRICT;
    CREATE TABLE path_registry (
      place_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      component_id TEXT NOT NULL,
      abs_path TEXT NOT NULL,
      registered_at INTEGER NOT NULL,
      PRIMARY KEY (place_id, project_id, component_id),
      UNIQUE (place_id, abs_path),
      FOREIGN KEY (project_id, component_id) REFERENCES project_components(project_id, component_id) ON DELETE CASCADE
    ) STRICT;
  `,
};
