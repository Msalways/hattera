// Memory eval fix M7: predicate vocabularies, and the work vocabulary.
//
// The predicate table (0051) becomes a small registry. Each predicate now
// names the vocabulary it belongs to and, optionally, the scope kinds its
// facts belong in:
// - knowledge_predicate.vocabulary: `core` for the 0051 seed, or the name of
//   a registered vocabulary;
// - knowledge_predicate_scope: one row per scope kind a predicate's facts
//   may be filed in. A predicate with no rows fits every scope, as every
//   0051 predicate did and still does.
// Extraction offers a job only the predicates that fit its episodes' scope,
// and refuses a fact filed in a scope its predicate does not fit
// (server/knowledge/extract.ts). Nothing in the core names a vocabulary's
// predicates: the vocabulary is data, like the 0051 seed.
//
// The work vocabulary: bugs, features and the parts of an app are facts
// about that app, so they belong to a project's scope. It adds what the
// memory eval could not store (a bug in an app or feature, its status, what
// fixed it) and the links between parts (depends on, part of, covered by).
//
// Number 0075: 0073 and 0074 are the U1 and U2 spares of rnd/finish-plan.md
// section 3.1, and a lower reserved number may still land after this one.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

type ScopeKind = "personal" | "work_prefs" | "project" | "role" | "run" | "peer" | "legacy";
type Entry = readonly [name: string, cardinality: "one" | "many", meaning: string, scopes: readonly ScopeKind[]];

const WORK: readonly Entry[] = [
  ["has_feature", "many", "the subject (an app, product or component) has the object feature", ["project"]],
  ["has_bug", "many", "the subject (an app, feature or component) has the object bug or defect; the statement says what goes wrong", ["project"]],
  ["status", "one", "the subject's current state (a bug, feature or task: open, in progress, fixed, shipped, dropped)", ["project"]],
  ["fixed_by", "many", "the subject (a bug or problem) was or will be fixed by the object (a change, library or approach)", ["project"]],
  ["depends_on", "many", "the subject (an app, feature or component) needs the object to work", ["project"]],
  ["part_of", "many", "the subject is a part of the object (a feature of an app, a component of a feature)", ["project"]],
  ["covered_by", "many", "the subject is tested or checked by the object (a test, suite or check)", ["project"]],
];

function registerWork(db: DatabaseSync): void {
  const predicate = db.prepare("INSERT INTO knowledge_predicate (name, cardinality, meaning, source, vocabulary) VALUES (?, ?, ?, 'seed', 'work')");
  const scope = db.prepare("INSERT INTO knowledge_predicate_scope (predicate, scope_kind) VALUES (?, ?)");
  for (const [name, cardinality, meaning, scopes] of WORK) {
    predicate.run(name, cardinality, meaning);
    for (const kind of scopes) scope.run(name, kind);
  }
}

export const migration0075PredicateVocabularies: HdbMigration = {
  number: 75,
  name: "0075_predicate_vocabularies",
  sql: `
    ALTER TABLE knowledge_predicate ADD COLUMN vocabulary TEXT NOT NULL DEFAULT 'core'
      CHECK (vocabulary GLOB '[a-z]*' AND vocabulary NOT GLOB '*[^a-z_]*');
    CREATE TABLE knowledge_predicate_scope (
      predicate TEXT NOT NULL REFERENCES knowledge_predicate(name),
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('personal', 'work_prefs', 'project', 'role', 'run', 'peer', 'legacy')),
      PRIMARY KEY (predicate, scope_kind)
    ) STRICT;
  `,
  data: registerWork,
};
