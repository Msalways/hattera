// K-01: the knowledge core (rnd/knowledge-and-store.md 3.1, knowledge-slices
// K-01). Episodes are what was said, with who said it and who may see it;
// facts are one plain sentence each, with at least one source episode and a
// verbatim span (K-1, checked by server/knowledge/store.ts, the only writer).
//
// Ids are INTEGER PRIMARY KEY (rowid aliases): the FTS5 indexes key on them,
// VACUUM never renumbers them, and the embedding add-on binds fact ids as
// BigInt (K-16).
//
// Schema-level invariants:
// - A fact is never edited in place: an UPDATE that changes any column but
//   status, retired_at, superseded_by, valid_to (closing validity is part of
//   supersession, K-06), confidence, pinned, tier and last_served_at is
//   refused by trigger.
// - An episode is immutable except its text, which only the owner's privacy
//   delete (K-15) clears.
// - knowledge_ledger is append-only (appendOnlySql). Its rows carry ids and
//   metadata, never fact or episode text, so a privacy delete leaves no copy.
// - The search indexes are derived (K-7). episode_fts is external content on
//   episode.text. fact_fts is external content on the view fact_fts_source:
//   the statement, the subject entity's aliases and the enrichment terms of
//   every proposed or active fact, so a fact leaves the index when it is
//   retired. Triggers keep both in step with every write, and
//   `INSERT INTO fact_fts(fact_fts) VALUES ('rebuild')` rebuilds from scratch.
//   Each trigger reads the view's row before a change (FTS5 'delete') and
//   after it, so the values removed are always the values indexed. The view
//   uses no table-valued function: FTS5 reads it as main.fact_fts_source, and
//   SQLite then looks for json_each as a table in main. That is why
//   fact_terms.terms is plain text, one term per line, not a JSON array.
import type { HdbMigration } from "../migrate.ts";
import { appendOnlySql } from "../sql.ts";

const SCOPE_CHECK = (column: string) =>
  `CHECK (${["personal", "work_prefs", "project", "role", "run", "peer", "legacy"].map((kind) => `${column} GLOB '${kind}:?*'`).join(" OR ")})`;
const TRUST = "('owner', 'peer', 'bot', 'external', 'system')";
const FACT_FTS_ROW = "id, statement, aliases, terms";

/** Re-index the facts a change touches: FTS5 'delete' with the indexed values
 * before it, a fresh row after it. `where` names those facts in the view. */
function refreshFactFts(name: string, event: "INSERT" | "UPDATE" | "DELETE", table: string, where: string): string {
  const before = event === "INSERT" ? "NEW" : "OLD";
  const after = event === "DELETE" ? "OLD" : "NEW";
  return `
    CREATE TRIGGER ${name}_before BEFORE ${event} ON ${table} BEGIN
      INSERT INTO fact_fts (fact_fts, rowid, statement, aliases, terms)
        SELECT 'delete', ${FACT_FTS_ROW} FROM fact_fts_source WHERE ${where.replaceAll("$", before)};
    END;
    CREATE TRIGGER ${name}_after AFTER ${event} ON ${table} BEGIN
      INSERT INTO fact_fts (rowid, statement, aliases, terms)
        SELECT ${FACT_FTS_ROW} FROM fact_fts_source WHERE ${where.replaceAll("$", after)};
    END;`;
}

export const migration0047KnowledgeCore: HdbMigration = {
  number: 47,
  name: "0047_knowledge_core",
  sql: `
    CREATE TABLE episode (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('message', 'run_result', 'document', 'owner_edit', 'import', 'code_scan')),
      kind_data_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(kind_data_json) AND json_type(kind_data_json) = 'object'),
      source_ref TEXT,
      principal TEXT NOT NULL CHECK (length(principal) > 0),
      trust TEXT NOT NULL CHECK (trust IN ${TRUST}),
      scope TEXT NOT NULL ${SCOPE_CHECK("scope")},
      occurred_at INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      text TEXT NOT NULL
    ) STRICT;
    CREATE INDEX episode_scope ON episode(scope, occurred_at);
    CREATE INDEX episode_source ON episode(source_ref);
    CREATE TRIGGER episode_immutable BEFORE UPDATE ON episode
      WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.kind_data_json IS NOT OLD.kind_data_json
        OR NEW.source_ref IS NOT OLD.source_ref OR NEW.principal IS NOT OLD.principal OR NEW.trust IS NOT OLD.trust
        OR NEW.scope IS NOT OLD.scope OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
      BEGIN SELECT RAISE(ABORT, 'episode is immutable; only its text may be cleared'); END;

    CREATE TABLE episode_audience (
      episode_id INTEGER NOT NULL REFERENCES episode(id),
      principal TEXT NOT NULL CHECK (length(principal) > 0),
      PRIMARY KEY (episode_id, principal)
    ) STRICT;
    CREATE INDEX episode_audience_principal ON episode_audience(principal);

    CREATE VIRTUAL TABLE episode_fts USING fts5(text, content = 'episode', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER episode_fts_insert AFTER INSERT ON episode BEGIN
      INSERT INTO episode_fts (rowid, text) VALUES (NEW.id, NEW.text);
    END;
    CREATE TRIGGER episode_fts_delete AFTER DELETE ON episode BEGIN
      INSERT INTO episode_fts (episode_fts, rowid, text) VALUES ('delete', OLD.id, OLD.text);
    END;
    CREATE TRIGGER episode_fts_update AFTER UPDATE OF text ON episode BEGIN
      INSERT INTO episode_fts (episode_fts, rowid, text) VALUES ('delete', OLD.id, OLD.text);
      INSERT INTO episode_fts (rowid, text) VALUES (NEW.id, NEW.text);
    END;

    CREATE TABLE entity (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('person', 'principal', 'project', 'component', 'file', 'symbol', 'feature', 'requirement', 'decision', 'place', 'org', 'topic')),
      canonical_name TEXT NOT NULL CHECK (length(canonical_name) > 0),
      normalised_name TEXT NOT NULL CHECK (length(normalised_name) > 0),
      scope TEXT NOT NULL ${SCOPE_CHECK("scope")},
      merged_into INTEGER REFERENCES entity(id) CHECK (merged_into IS NULL OR merged_into <> id),
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX entity_name ON entity(scope, normalised_name, kind);

    CREATE TABLE entity_alias (
      entity_id INTEGER NOT NULL REFERENCES entity(id),
      alias TEXT NOT NULL CHECK (length(alias) > 0),
      normalised_alias TEXT NOT NULL CHECK (length(normalised_alias) > 0),
      source TEXT NOT NULL,
      PRIMARY KEY (entity_id, normalised_alias)
    ) STRICT;
    CREATE INDEX entity_alias_lookup ON entity_alias(normalised_alias);

    CREATE TABLE fact (
      id INTEGER PRIMARY KEY,
      subject_entity_id INTEGER NOT NULL REFERENCES entity(id),
      predicate TEXT NOT NULL CHECK (length(predicate) > 0),
      object_entity_id INTEGER REFERENCES entity(id),
      object_literal TEXT,
      statement TEXT NOT NULL CHECK (length(statement) > 0),
      scope TEXT NOT NULL ${SCOPE_CHECK("scope")},
      valid_from INTEGER,
      valid_to INTEGER,
      recorded_at INTEGER NOT NULL,
      retired_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('proposed', 'active', 'superseded', 'retracted', 'stale', 'orphaned')),
      superseded_by INTEGER REFERENCES fact(id),
      confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal', 'personal', 'health', 'secret-ref')),
      trust TEXT NOT NULL CHECK (trust IN ${TRUST}),
      tier TEXT NOT NULL DEFAULT 'hot' CHECK (tier IN ('hot', 'cold')),
      last_served_at INTEGER,
      CHECK ((object_entity_id IS NULL) <> (object_literal IS NULL)),
      CHECK (status <> 'superseded' OR superseded_by IS NOT NULL),
      CHECK (superseded_by IS NULL OR superseded_by <> id)
    ) STRICT;
    CREATE INDEX fact_subject ON fact(subject_entity_id, predicate, status);
    CREATE INDEX fact_object ON fact(object_entity_id) WHERE object_entity_id IS NOT NULL;
    CREATE INDEX fact_scope_status ON fact(scope, status);
    CREATE TRIGGER fact_immutable BEFORE UPDATE ON fact
      WHEN NEW.id IS NOT OLD.id OR NEW.subject_entity_id IS NOT OLD.subject_entity_id OR NEW.predicate IS NOT OLD.predicate
        OR NEW.object_entity_id IS NOT OLD.object_entity_id OR NEW.object_literal IS NOT OLD.object_literal
        OR NEW.statement IS NOT OLD.statement OR NEW.scope IS NOT OLD.scope OR NEW.valid_from IS NOT OLD.valid_from
        OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.sensitivity IS NOT OLD.sensitivity OR NEW.trust IS NOT OLD.trust
      BEGIN SELECT RAISE(ABORT, 'fact is never edited in place; only its status, retirement, supersession, confidence, pin, tier and last served time change'); END;

    CREATE TABLE fact_audience (
      fact_id INTEGER NOT NULL REFERENCES fact(id),
      principal TEXT NOT NULL CHECK (length(principal) > 0),
      PRIMARY KEY (fact_id, principal)
    ) STRICT;
    CREATE INDEX fact_audience_principal ON fact_audience(principal);

    CREATE TABLE fact_source (
      fact_id INTEGER NOT NULL REFERENCES fact(id),
      episode_id INTEGER NOT NULL REFERENCES episode(id),
      quoted_span TEXT NOT NULL CHECK (length(quoted_span) > 0),
      span_start INTEGER NOT NULL CHECK (span_start >= 0),
      span_end INTEGER NOT NULL CHECK (span_end > span_start),
      PRIMARY KEY (fact_id, episode_id, span_start)
    ) STRICT;
    CREATE INDEX fact_source_episode ON fact_source(episode_id);

    CREATE TABLE fact_terms (
      fact_id INTEGER NOT NULL REFERENCES fact(id),
      extractor_version TEXT NOT NULL CHECK (length(extractor_version) > 0),
      terms TEXT NOT NULL CHECK (length(terms) > 0),
      PRIMARY KEY (fact_id, extractor_version)
    ) STRICT;

    CREATE VIEW fact_fts_source AS
      SELECT f.id AS id,
        f.statement AS statement,
        coalesce((SELECT group_concat(a.alias, ' ' ORDER BY a.normalised_alias) FROM entity_alias a WHERE a.entity_id = f.subject_entity_id), '') AS aliases,
        coalesce((SELECT group_concat(t.terms, ' ' ORDER BY t.extractor_version) FROM fact_terms t WHERE t.fact_id = f.id), '') AS terms
      FROM fact f
      WHERE f.status IN ('proposed', 'active');
    CREATE VIRTUAL TABLE fact_fts USING fts5(statement, aliases, terms, content = 'fact_fts_source', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
    CREATE TRIGGER fact_fts_insert AFTER INSERT ON fact BEGIN
      INSERT INTO fact_fts (rowid, statement, aliases, terms) SELECT ${FACT_FTS_ROW} FROM fact_fts_source WHERE id = NEW.id;
    END;
    CREATE TRIGGER fact_fts_status_before BEFORE UPDATE OF status ON fact WHEN NEW.status IS NOT OLD.status BEGIN
      INSERT INTO fact_fts (fact_fts, rowid, statement, aliases, terms) SELECT 'delete', ${FACT_FTS_ROW} FROM fact_fts_source WHERE id = OLD.id;
    END;
    CREATE TRIGGER fact_fts_status_after AFTER UPDATE OF status ON fact WHEN NEW.status IS NOT OLD.status BEGIN
      INSERT INTO fact_fts (rowid, statement, aliases, terms) SELECT ${FACT_FTS_ROW} FROM fact_fts_source WHERE id = NEW.id;
    END;
    CREATE TRIGGER fact_fts_delete BEFORE DELETE ON fact BEGIN
      INSERT INTO fact_fts (fact_fts, rowid, statement, aliases, terms) SELECT 'delete', ${FACT_FTS_ROW} FROM fact_fts_source WHERE id = OLD.id;
    END;
    ${refreshFactFts("fact_fts_terms_insert", "INSERT", "fact_terms", "id = $.fact_id")}
    ${refreshFactFts("fact_fts_terms_update", "UPDATE", "fact_terms", "id IN (OLD.fact_id, NEW.fact_id)")}
    ${refreshFactFts("fact_fts_terms_delete", "DELETE", "fact_terms", "id = $.fact_id")}
    ${refreshFactFts("fact_fts_alias_insert", "INSERT", "entity_alias", "id IN (SELECT id FROM fact WHERE subject_entity_id = $.entity_id)")}
    ${refreshFactFts("fact_fts_alias_update", "UPDATE", "entity_alias", "id IN (SELECT id FROM fact WHERE subject_entity_id IN (OLD.entity_id, NEW.entity_id))")}
    ${refreshFactFts("fact_fts_alias_delete", "DELETE", "entity_alias", "id IN (SELECT id FROM fact WHERE subject_entity_id = $.entity_id)")}

    CREATE TABLE memory_review (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('accept_fact', 'merge_entities', 'conflict', 'stale_decision')),
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected')),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      CHECK ((status = 'open') = (resolved_at IS NULL))
    ) STRICT;
    CREATE INDEX memory_review_open ON memory_review(status, kind, created_at);

    CREATE TABLE never_infer (
      fingerprint TEXT NOT NULL CHECK (length(fingerprint) > 0),
      scope TEXT NOT NULL ${SCOPE_CHECK("scope")},
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (fingerprint, scope)
    ) STRICT;

    CREATE TABLE knowledge_ledger (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      actor TEXT NOT NULL CHECK (length(actor) > 0),
      action TEXT NOT NULL CHECK (length(action) > 0),
      target_kind TEXT NOT NULL CHECK (target_kind IN ('episode', 'entity', 'fact', 'review', 'never_infer')),
      target_id TEXT NOT NULL,
      detail_json TEXT NOT NULL CHECK (json_valid(detail_json) AND json_type(detail_json) = 'object')
    ) STRICT;
    CREATE INDEX knowledge_ledger_target ON knowledge_ledger(target_kind, target_id);
    ${appendOnlySql("knowledge_ledger")}
  `,
};
