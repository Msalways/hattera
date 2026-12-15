// K-15: the owner's corrections to active knowledge (KS3): edit, retract,
// "why do you think that?", unmerge, and the privacy delete.
//
// - Edit: the owner's own wording becomes an active fact (trust owner, so it
//   ranks above inferred ones) that supersedes the old one.
// - Retract: the fact is retracted and never inferred again: never_infer rows
//   with factFingerprint (predicates.ts, what extraction checks) for every
//   name its subject and object go by, in its scope.
// - Why: the fact's source episodes, each with the exact words quoted.
// - Unmerge: the entity stands alone again (store.unmergeEntity); its facts
//   never moved, so each is back with the entity its episode named.
// - Privacy delete: the words of an episode, and every fact no other episode
//   supports, leave hattera.db: the set is one SQL statement (a provenance
//   refcount, as Graphiti does it), and store.privacyDelete applies it in
//   one transaction with one ledger row of ids. Deleting a fact deletes the
//   episodes it was learned from too, so it cannot be learned again from
//   them; a fact another episode also supports survives the delete of one.
//   The v1 files and transcripts are not hattera.db and are not touched;
//   the legacy import keeps its content hash, so a re-import does not bring
//   a deleted line back. Backups taken earlier are not reached (design
//   question 12), nor are the v1 memory files and the chat history
//   (messages.db): the confirmation says both.
import type { DatabaseSync } from "node:sqlite";

import type { ReviewSource } from "../../shared/knowledge.ts";
import { inTransaction } from "../routing/transaction.ts";
import { factFingerprint } from "./predicates.ts";
import { KnowledgeReviewError, type ReviewViewer } from "./review.ts";
import type { KnowledgeActor, KnowledgeStore, PrivacyDeleteReport } from "./store.ts";

const OWNER: KnowledgeActor = "owner";

export const PRIVACY_DELETE_NOTICE =
  "Deleted from Hattera's memory: the words, the facts learned only from them, their search index and their review items. " +
  "Backups of hattera.db taken before now still hold them until those backups are removed; this delete does not reach them. " +
  "Your old memory files (each bot's MEMORY.md and memory folder, About me, team memory) and your chat history (messages.db) " +
  "still hold the words too: this delete does not touch them, so remove the words there yourself.";

export class KnowledgeCorrectionError extends Error {
  readonly code: "not_found" | "invalid";
  constructor(code: "not_found" | "invalid", message: string) {
    super(message);
    this.name = "KnowledgeCorrectionError";
    this.code = code;
  }
}

interface FactRow {
  id: number;
  subject_entity_id: number;
  predicate: string;
  object_entity_id: number | null;
  object_literal: string | null;
  statement: string;
  scope: string;
  status: string;
  valid_from: number | null;
  sensitivity: "normal" | "personal" | "health" | "secret-ref";
  deleted_at: number | null;
}

function factRow(db: DatabaseSync, id: number): FactRow {
  const row = db.prepare(`SELECT id, subject_entity_id, predicate, object_entity_id, object_literal, statement, scope, status, valid_from, sensitivity, deleted_at
    FROM fact WHERE id = ?`).get(id) as FactRow | undefined;
  if (!row || row.deleted_at !== null) throw new KnowledgeCorrectionError("not_found", `There is no fact ${id}.`);
  return { ...row, id: Number(row.id), subject_entity_id: Number(row.subject_entity_id), object_entity_id: row.object_entity_id === null ? null : Number(row.object_entity_id) };
}

/** Every name an entity goes by: its canonical name and aliases. */
function namesOf(db: DatabaseSync, id: number): string[] {
  const canonical = (db.prepare("SELECT canonical_name FROM entity WHERE id = ?").get(id) as { canonical_name: string } | undefined)?.canonical_name;
  const aliases = (db.prepare("SELECT alias FROM entity_alias WHERE entity_id = ? ORDER BY normalised_alias").all(id) as { alias: string }[]).map((row) => row.alias);
  return [...new Set([...(canonical ? [canonical] : []), ...aliases])];
}

/** The never_infer rows that keep a fact from being learned again: one per
 * name of its subject and of its object, in its scope. */
export function neverInferRows(db: DatabaseSync, factId: number): { fingerprint: string; scope: string }[] {
  const row = db.prepare("SELECT subject_entity_id, predicate, object_entity_id, object_literal, scope FROM fact WHERE id = ?").get(factId) as
    Pick<FactRow, "subject_entity_id" | "predicate" | "object_entity_id" | "object_literal" | "scope"> | undefined;
  if (!row) return [];
  const objects = row.object_literal !== null ? [row.object_literal] : namesOf(db, Number(row.object_entity_id));
  return namesOf(db, Number(row.subject_entity_id)).flatMap((subject) =>
    objects.map((object) => ({ fingerprint: factFingerprint(subject, row.predicate, object), scope: row.scope })));
}

/** Retract a fact and never infer it again (review's reject uses it too). */
export function retractForGood(db: DatabaseSync, store: KnowledgeStore, factId: number, why: string): void {
  store.setStatus(factId, "retracted", OWNER);
  for (const row of neverInferRows(db, factId)) store.addNeverInfer(row.fingerprint, row.scope, why, OWNER);
}

/** Why the store holds a fact: its sources with the exact words. An owner's
 * own fact has none (`ownerEdit`). The owner's in person only, like the
 * review list: every run is refused (a run reads facts through retrieve()
 * and knowledgeGet(), under its audience). */
export function whyFact(db: DatabaseSync, viewer: ReviewViewer, factId: number): { statement: string; ownerEdit: boolean; sources: ReviewSource[] } {
  if (viewer !== "owner") throw new KnowledgeReviewError("owner_only", "Only the owner asks why, from Settings.");
  const row = factRow(db, factId);
  const sources = (db.prepare(`SELECT s.episode_id, s.quoted_span, e.occurred_at, e.principal FROM fact_source s JOIN episode e ON e.id = s.episode_id
    WHERE s.fact_id = ? ORDER BY e.occurred_at, s.episode_id, s.span_start`).all(factId) as { episode_id: number; quoted_span: string; occurred_at: number; principal: string }[])
    .map((source) => ({ episodeId: Number(source.episode_id), at: Number(source.occurred_at), principal: source.principal, span: source.quoted_span }));
  return { statement: row.statement, ownerEdit: sources.length === 0, sources };
}

/** What a privacy delete would take: the episodes (named, plus the sources
 * of the named facts) and every fact no other episode supports. */
export function privacyDeletePlan(db: DatabaseSync, target: { factIds?: readonly number[]; episodeIds?: readonly number[] }) {
  const named = [...new Set(target.factIds ?? [])];
  for (const id of named) factRow(db, id);
  for (const id of target.episodeIds ?? []) {
    const row = db.prepare("SELECT deleted_at FROM episode WHERE id = ?").get(id) as { deleted_at: number | null } | undefined;
    if (!row || row.deleted_at !== null) throw new KnowledgeCorrectionError("not_found", `There is no episode ${id}.`);
  }
  const episodes = (db.prepare(`SELECT value AS id FROM json_each(?) UNION SELECT episode_id FROM fact_source WHERE fact_id IN (SELECT value FROM json_each(?)) ORDER BY 1`)
    .all(JSON.stringify(target.episodeIds ?? []), JSON.stringify(named)) as { id: number }[]).map((row) => Number(row.id));
  // The provenance refcount: a fact goes when it is named, or when every one
  // of its sources is among the episodes deleted.
  const facts = (db.prepare(`SELECT f.id FROM fact f WHERE f.deleted_at IS NULL AND (f.id IN (SELECT value FROM json_each(?1))
      OR (EXISTS (SELECT 1 FROM fact_source s WHERE s.fact_id = f.id AND s.episode_id IN (SELECT value FROM json_each(?2)))
        AND NOT EXISTS (SELECT 1 FROM fact_source s WHERE s.fact_id = f.id AND s.episode_id NOT IN (SELECT value FROM json_each(?2)))))
    ORDER BY f.id`).all(JSON.stringify(named), JSON.stringify(episodes)) as { id: number }[]).map((row) => Number(row.id));
  const entityIds = (db.prepare(`SELECT subject_entity_id AS id FROM fact WHERE id IN (SELECT value FROM json_each(?1))
      UNION SELECT object_entity_id FROM fact WHERE id IN (SELECT value FROM json_each(?1)) AND object_entity_id IS NOT NULL ORDER BY 1`)
    .all(JSON.stringify(facts)) as { id: number }[]).map((row) => Number(row.id));
  const neverInfer = facts.flatMap((id) => neverInferRows(db, id));
  return { factIds: facts, episodeIds: episodes, entityIds, neverInfer };
}

export interface KnowledgeCorrections {
  edit(factId: number, edit: { statement: string; object?: string }): number;
  retract(factId: number): void;
  unmerge(entityId: number): void;
  /** What would go, and the notice the owner confirms. */
  previewDelete(target: { factIds?: readonly number[]; episodeIds?: readonly number[] }): { facts: number; episodes: number; notice: string };
  privacyDelete(target: { factIds?: readonly number[]; episodeIds?: readonly number[] }): PrivacyDeleteReport & { notice: string };
}

export function createKnowledgeCorrections(db: DatabaseSync, store: KnowledgeStore): KnowledgeCorrections {
  return {
    edit(factId, edit) {
      const statement = edit.statement.replace(/\s+/g, " ").trim();
      if (!statement) throw new KnowledgeCorrectionError("invalid", "An edited fact needs its sentence.");
      const row = factRow(db, factId);
      if (row.status !== "active") throw new KnowledgeCorrectionError("invalid", `Fact ${factId} is ${row.status}; only an active fact is edited here.`);
      const audience = (db.prepare("SELECT principal FROM fact_audience WHERE fact_id = ? ORDER BY principal").all(factId) as { principal: string }[]).map((entry) => entry.principal);
      const object = edit.object?.trim()
        ? { literal: edit.object.trim() }
        : row.object_literal !== null ? { literal: row.object_literal } : { entityId: row.object_entity_id! };
      const owned = store.addFact({
        subjectEntityId: row.subject_entity_id, predicate: row.predicate, object, statement, scope: row.scope, audience,
        validFrom: row.valid_from, status: "active", confidence: 1, sensitivity: row.sensitivity, trust: "owner",
      }, [], OWNER);
      store.setStatus(factId, "superseded", OWNER, { supersededBy: owned });
      return owned;
    },

    retract(factId) {
      const row = factRow(db, factId);
      if (row.status === "retracted") throw new KnowledgeCorrectionError("invalid", `Fact ${factId} is already retracted.`);
      retractForGood(db, store, factId, "Retracted by the owner");
    },

    unmerge(entityId) {
      store.unmergeEntity(entityId, OWNER);
    },

    previewDelete(target) {
      const plan = privacyDeletePlan(db, target);
      return { facts: plan.factIds.length, episodes: plan.episodeIds.length, notice: PRIVACY_DELETE_NOTICE };
    },

    privacyDelete(target) {
      // Planned and applied in one transaction: nothing changes in between.
      return inTransaction(db, () => ({ ...store.privacyDelete(privacyDeletePlan(db, target), "owner"), notice: PRIVACY_DELETE_NOTICE }));
    },
  };
}
