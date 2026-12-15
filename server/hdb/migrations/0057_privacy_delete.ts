// K-15: the owner's privacy delete (rnd/knowledge-and-store.md 3.10 K-3,
// design question 11). A deleted fact or episode keeps its row and id,
// because append-only records point at it (session_served, receipts by id,
// a successor's superseded_by), but loses its words: `deleted_at` marks it,
// and the immutability triggers of 0047 are replaced by ones that allow
// exactly that change and nothing else.
//
// - fact: once, to status `retracted`, statement and object `[deleted]`
//   (no object entity), with deleted_at set; everything else as it was.
// - episode: once, text '' and kind data '{}', with deleted_at set. Clearing
//   the text alone stays allowed, as before.
// After that a deleted row never changes again.
import type { HdbMigration } from "../migrate.ts";

export const DELETED_TEXT = "[deleted]";

export const migration0057PrivacyDelete: HdbMigration = {
  number: 57,
  name: "0057_privacy_delete",
  sql: `
    ALTER TABLE fact ADD COLUMN deleted_at INTEGER;
    ALTER TABLE episode ADD COLUMN deleted_at INTEGER;

    DROP TRIGGER fact_immutable;
    CREATE TRIGGER fact_immutable BEFORE UPDATE ON fact
      WHEN (NEW.id IS NOT OLD.id OR NEW.subject_entity_id IS NOT OLD.subject_entity_id OR NEW.predicate IS NOT OLD.predicate
          OR NEW.scope IS NOT OLD.scope OR NEW.valid_from IS NOT OLD.valid_from OR NEW.recorded_at IS NOT OLD.recorded_at
          OR NEW.sensitivity IS NOT OLD.sensitivity OR NEW.trust IS NOT OLD.trust
          OR (OLD.deleted_at IS NOT NULL AND (NEW.status IS NOT OLD.status OR NEW.deleted_at IS NOT OLD.deleted_at))
          OR ((NEW.object_entity_id IS NOT OLD.object_entity_id OR NEW.object_literal IS NOT OLD.object_literal OR NEW.statement IS NOT OLD.statement
                OR NEW.deleted_at IS NOT OLD.deleted_at)
              AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.status = 'retracted'
                AND NEW.statement = '${DELETED_TEXT}' AND NEW.object_literal = '${DELETED_TEXT}' AND NEW.object_entity_id IS NULL)))
      BEGIN SELECT RAISE(ABORT, 'fact is never edited in place; only its status, retirement, supersession, confidence, pin, tier and last served time change, and a privacy delete clears its words'); END;

    DROP TRIGGER episode_immutable;
    CREATE TRIGGER episode_immutable BEFORE UPDATE ON episode
      WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.source_ref IS NOT OLD.source_ref OR NEW.principal IS NOT OLD.principal
        OR NEW.trust IS NOT OLD.trust OR NEW.scope IS NOT OLD.scope OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
        OR (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS NOT OLD.deleted_at OR NEW.text IS NOT OLD.text OR NEW.kind_data_json IS NOT OLD.kind_data_json))
        OR ((NEW.kind_data_json IS NOT OLD.kind_data_json OR NEW.deleted_at IS NOT OLD.deleted_at)
          AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.text = '' AND NEW.kind_data_json = '{}'))
      BEGIN SELECT RAISE(ABORT, 'episode is immutable; only its text may be cleared, and a privacy delete clears its words'); END;
  `,
};
