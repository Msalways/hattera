// K-05: the predicate vocabulary extraction may use, and the record of each
// extraction's result (rnd/knowledge-slices.md K-05).
//
// knowledge_predicate: the relations a fact may state, each with its
// cardinality: `one` (a subject has one value at a time, so a new value may
// supersede the old, K-06) or `many`. The seed is data and owner-editable
// later; a fact whose predicate is not listed is rejected and counted.
//
// extraction_result: one row per extraction, keyed by its idempotency key
// (the episode ids and the extractor version). A replayed job finds it and
// adds nothing; the same key with a different payload is an explicit
// conflict, never a silent second write. report_json counts what was
// accepted and what each check rejected.
import type { HdbMigration } from "../migrate.ts";

const SEED: ReadonlyArray<readonly [name: string, cardinality: "one" | "many", meaning: string]> = [
  ["preferred_name", "one", "the name the subject wants to be called"],
  ["lives_in", "one", "the place the subject lives now"],
  ["located_in", "one", "where an organisation, place or thing is"],
  ["works_at", "one", "the organisation the subject works for now"],
  ["has_role", "one", "the subject's job title or role"],
  ["born_on", "one", "the subject's date of birth"],
  ["timezone", "one", "the time zone the subject keeps"],
  ["partner_of", "one", "the subject is the object's spouse or partner"],
  ["reports_to", "one", "the subject's manager is the object"],
  ["diet", "one", "the way the subject eats (vegetarian, halal, and so on)"],
  ["family_of", "many", "the subject is a family member of the object"],
  ["friend_of", "many", "the subject is a friend of the object"],
  ["colleague_of", "many", "the subject works with the object"],
  ["accountant_of", "many", "the subject does the object's accounts or taxes"],
  ["doctor_of", "many", "the subject is the object's doctor or clinician"],
  ["lawyer_of", "many", "the subject is the object's lawyer"],
  ["advisor_of", "many", "the subject advises the object (finance, career, and so on)"],
  ["member_of", "many", "the subject belongs to the object (a team, club or group)"],
  ["works_on", "many", "the subject works on the object (a project or product)"],
  ["owns", "many", "the subject owns the object"],
  ["uses", "many", "the subject uses the object (a tool, app or service)"],
  ["likes", "many", "the subject likes the object"],
  ["dislikes", "many", "the subject dislikes the object"],
  ["prefers", "many", "the subject prefers the object, or prefers things done this way"],
  ["allergic_to", "many", "the subject is allergic to the object"],
  ["speaks", "many", "a language the subject speaks"],
  ["has_pet", "many", "an animal the subject keeps"],
  ["hobby", "many", "something the subject does for enjoyment"],
  ["studies", "many", "something the subject is learning or studying"],
  ["goal", "many", "something the subject wants to achieve"],
  ["plans", "many", "something the subject plans to do, with its date when known"],
  ["decided", "many", "a decision the subject made"],
  ["deadline", "many", "something that is due, with its date"],
];

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;

export const migration0051Predicates: HdbMigration = {
  number: 51,
  name: "0051_predicates",
  sql: `
    CREATE TABLE knowledge_predicate (
      name TEXT PRIMARY KEY CHECK (name GLOB '[a-z]*' AND name NOT GLOB '*[^a-z_]*'),
      cardinality TEXT NOT NULL CHECK (cardinality IN ('one', 'many')),
      meaning TEXT NOT NULL CHECK (length(meaning) > 0),
      source TEXT NOT NULL CHECK (source IN ('seed', 'owner'))
    ) STRICT;
    INSERT INTO knowledge_predicate (name, cardinality, meaning, source) VALUES
      ${SEED.map(([name, cardinality, meaning]) => `(${quote(name)}, ${quote(cardinality)}, ${quote(meaning)}, 'seed')`).join(",\n      ")};

    CREATE TABLE extraction_result (
      idempotency_key TEXT PRIMARY KEY,
      payload_hash TEXT NOT NULL CHECK (length(payload_hash) > 0),
      fact_ids_json TEXT NOT NULL CHECK (json_valid(fact_ids_json) AND json_type(fact_ids_json) = 'array'),
      report_json TEXT NOT NULL CHECK (json_valid(report_json) AND json_type(report_json) = 'object'),
      job_id INTEGER REFERENCES knowledge_job(id),
      created_at INTEGER NOT NULL
    ) STRICT;
  `,
};
