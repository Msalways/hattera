// K-07: retrieval receipts (rnd/knowledge-and-store.md 3.1 and 3.3 step 8,
// knowledge-slices K-07). One row per call of retrieve() or knowledge_get()
// in server/knowledge/retrieve.ts: which run or session asked, at which
// moment, a hash of the query (never its text), the candidate ids and scores
// of each ranked list, the ids served, the gate, cut, abstain and overflow
// decisions, and the tokens the slice cost (K-6, K-10).
//
// Receipts hold ids, scores and decisions, never fact, episode or query text,
// so a privacy delete (K-15) leaves no copy here. Only facts and episodes the
// run's audience may see are ever listed: the audience filter runs inside
// every candidate query, before ranking (K-2). The table is append-only.
//
// Two partial indexes on K-01's tables serve the read path: a successor
// fact finds the fact it superseded ("was: X until date", A4), and the
// entity walk follows merges through entity.merged_into in both directions.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

const JSON_OBJECT = (column: string) => `CHECK (json_valid(${column}) AND json_type(${column}) = 'object')`;

export const migration0052RetrievalReceipts: HdbMigration = {
  number: 52,
  name: "0052_retrieval_receipts",
  sql: `
    CREATE TABLE retrieval_receipt (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      subject_kind TEXT NOT NULL CHECK (subject_kind IN ('run', 'session')),
      subject_id TEXT NOT NULL CHECK (length(subject_id) > 0),
      moment TEXT NOT NULL CHECK (moment IN ('pin', 'envelope', 'tool')),
      query_hash TEXT NOT NULL CHECK (length(query_hash) = 64),
      lists_json TEXT NOT NULL ${JSON_OBJECT("lists_json")},
      served_json TEXT NOT NULL CHECK (json_valid(served_json) AND json_type(served_json) = 'array'),
      decisions_json TEXT NOT NULL ${JSON_OBJECT("decisions_json")},
      tokens INTEGER NOT NULL CHECK (tokens >= 0)
    ) STRICT;
    CREATE INDEX retrieval_receipt_subject ON retrieval_receipt(subject_kind, subject_id, at);
    ${appendOnlySql("retrieval_receipt")}

    CREATE INDEX fact_superseded_by ON fact(superseded_by) WHERE superseded_by IS NOT NULL;
    CREATE INDEX entity_merged_into ON entity(merged_into) WHERE merged_into IS NOT NULL;
  `,
};
