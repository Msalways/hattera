// K-16: the vector search add-on's tables (rnd/knowledge-slices.md K-16,
// rnd/finish-plan.md section 1.6). The add-on is off by default and search
// never depends on it (invariant K-11).
//
// - fact_embedding: one vector per fact, the source of truth for vectors.
//   Plain rows, so a VACUUM INTO copy keeps them and the brute-force index
//   (vector-index.ts) reads them with no extension at all. The sqlite-vec
//   table that mirrors them is made when the add-on turns on and dropped
//   when it turns off, never here (it needs the downloaded library).
// - embedding_state: one row, the owner's switch and the model the vectors
//   were made with. Backfill progress is counted from fact_embedding, so a
//   restart resumes where it stopped with no cursor to keep in step.
// Number 0055: K6's reservation; the runner applies it on a database that is
// already past it.
import type { HdbMigration } from "../migrate.ts";

export const migration0055Embeddings: HdbMigration = {
  number: 55,
  name: "0055_embeddings",
  sql: `
    CREATE TABLE fact_embedding (
      fact_id INTEGER PRIMARY KEY REFERENCES fact(id),
      model_id TEXT NOT NULL CHECK (length(model_id) > 0),
      dims INTEGER NOT NULL CHECK (dims > 0),
      vector BLOB NOT NULL CHECK (length(vector) = dims * 4),
      embedded_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX fact_embedding_model ON fact_embedding(model_id);

    CREATE TABLE embedding_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      model_id TEXT,
      changed_at INTEGER,
      changed_by TEXT,
      CHECK (enabled = 0 OR model_id IS NOT NULL)
    ) STRICT;
    INSERT INTO embedding_state (id, enabled) VALUES (1, 0);
  `,
};
