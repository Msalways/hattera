// Benchmark fix F2a: an owner's standing rules, kept word for word.
//
// One predicate in the registry (0051, vocabularies and scopes 0075):
// `standing_rule`, in its own `rules` vocabulary. A standing rule is an
// owner's explicit instruction for all later work ("from now on", "every
// ticket", "house rules", a numbered list given as binding). Its value and
// its statement are the owner's own words for that one rule, verbatim, and
// extraction refuses one whose quoted span does not hold the whole rule
// (server/knowledge/extract.ts). It is filed in the project the owner names,
// or in the owner's work preferences when the rule holds for all their work,
// so those are the only scope kinds it fits. Cardinality `many`: a project
// has many rules, and a later rule that changes one supersedes it through
// the change-over-time check (K-06), with the old one kept as history.
//
// Number 0092: 0091 is reserved for another slice.
import type { HdbMigration } from "../migrate.ts";

export const migration0092StandingRules: HdbMigration = {
  number: 92,
  name: "0092_standing_rules",
  sql: `
    INSERT INTO knowledge_predicate (name, cardinality, meaning, source, vocabulary) VALUES ('standing_rule', 'many',
      'an explicit standing instruction from the owner for all later work on the subject (a project, or the owner''s work everywhere); the value is that one rule in the owner''s own words, verbatim',
      'seed', 'rules');
    INSERT INTO knowledge_predicate_scope (predicate, scope_kind) VALUES ('standing_rule', 'project'), ('standing_rule', 'work_prefs');
  `,
};
