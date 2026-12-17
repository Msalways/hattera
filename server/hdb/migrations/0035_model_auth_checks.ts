// Model facts, rule 3: a model blocked because a run failed to sign in on it
// is checked again with one short real turn (Hattera's sign-in check), on
// demand from the pool page or when the engine's credentials may have
// changed. One row per model of an engine instance (sign-in does not depend
// on the variant).
//
// Two things are kept apart: what the last check that got an answer showed
// (`observed`, signed in or refused), which routing reads beside the runs'
// own outcomes, and the last check of any kind (`last_*`), which the pool
// page shows. A check that could not tell (an error) changes only the
// latter, so it never undoes what an earlier check showed.
import type { HdbMigration } from "../migrate.ts";

export const migration0035ModelAuthChecks: HdbMigration = {
  number: 35,
  name: "0035_model_auth_checks",
  sql: `
    CREATE TABLE model_auth_checks (
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      observed TEXT CHECK (observed IN ('signed-in', 'refused')),
      observed_at INTEGER,
      last_outcome TEXT NOT NULL CHECK (last_outcome IN ('signed-in', 'refused', 'error')),
      last_detail TEXT NOT NULL,
      last_at INTEGER NOT NULL,
      last_automatic INTEGER NOT NULL CHECK (last_automatic IN (0, 1)),
      PRIMARY KEY (instance_id, model),
      CHECK ((observed IS NULL) = (observed_at IS NULL))
    ) STRICT;
  `,
};
