// When a component's test commands last came to stand as they do: one in
// use, or none and why (none saved, none tried, the last try did not pass).
// The project store sets it in the write that changes that, and in no other
// edit, so Needs you can tell a component that lost its test command again
// from one the owner already put aside (server/needs-you/check-setup.ts).
// NULL for a component whose state has not changed since this came in: it
// then stands since the component was made.
//
// Number 0095: after 0094.
import type { HdbMigration } from "../migrate.ts";

export const migration0095TestStateSince: HdbMigration = {
  number: 95,
  name: "0095_test_state_since",
  sql: `
    ALTER TABLE project_components ADD COLUMN test_state_since INTEGER;
  `,
};
