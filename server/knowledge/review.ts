// K-14: the owner's review of what knowledge proposes (KS3 option C):
// proposed facts, entity merges and conflicts, each with the quoted words it
// came from. Nothing proposed is pinned or served beyond the owner before
// the owner accepts it.
//
// - Accept a fact: it becomes active through store.setStatus, which also
//   applies a pending supersede (K-06): an earlier fact it replaces is closed
//   then, not before.
// - Reject a fact: retracted, plus never_infer rows (predicates.ts
//   factFingerprint, the fingerprint extraction checks) for every name its
//   subject and object go by, so it is not proposed again.
// - Edit a fact: the owner's own wording becomes an active fact with the
//   same sources, and supersedes the proposal; an earlier fact the proposal
//   was to replace is replaced by the owner's fact instead.
// - A merge item, accepted: the entities become one node (entity.merged_into)
//   with the one the owner picks; rejected, they stay apart. A merge is
//   undone with store.unmergeEntity.
// - A conflict item: the owner keeps one fact or both. Keeping the newer one
//   supersedes the older (activating the newer first if it was proposed);
//   keeping the older one rejects the newer; keeping both settles the item.
//
// The list is the owner's only: it holds peers' words (design question 5:
// the owner may read them, flagged as the peer's) and personal facts, so it
// is served to the owner in person (the admin route) and refused to every
// run, whatever its role or audience. It is a registered read path
// (read-paths.ts), so the canary suite checks that refusal.
import type { DatabaseSync } from "node:sqlite";

import type { FactStatus, KnowledgeReviewResponse, KnowledgeTrust, ReviewConflict, ReviewFact, ReviewMerge, ReviewSource } from "../../shared/knowledge.ts";
import { inTransaction } from "../routing/transaction.ts";
import { isPeer } from "./audience.ts";
import { retractForGood } from "./corrections.ts";
import type { KnowledgeActor, KnowledgeStore } from "./store.ts";

const OWNER: KnowledgeActor = "owner";

export type KnowledgeReviewErrorCode = "owner_only" | "not_found" | "invalid";

export class KnowledgeReviewError extends Error {
  readonly code: KnowledgeReviewErrorCode;
  constructor(code: KnowledgeReviewErrorCode, message: string) {
    super(message);
    this.name = "KnowledgeReviewError";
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
  status: FactStatus;
  sensitivity: ReviewFact["sensitivity"];
  trust: KnowledgeTrust;
  valid_from: number | null;
  confidence: number;
}

const FACT_COLUMNS = "id, subject_entity_id, predicate, object_entity_id, object_literal, statement, scope, status, sensitivity, trust, valid_from, confidence";

function factRow(db: DatabaseSync, id: number): FactRow {
  const row = db.prepare(`SELECT ${FACT_COLUMNS} FROM fact WHERE id = ?`).get(id) as FactRow | undefined;
  if (!row) throw new KnowledgeReviewError("not_found", `There is no fact ${id}.`);
  return { ...row, id: Number(row.id), subject_entity_id: Number(row.subject_entity_id), object_entity_id: row.object_entity_id === null ? null : Number(row.object_entity_id) };
}

const entityName = (db: DatabaseSync, id: number) =>
  (db.prepare("SELECT canonical_name FROM entity WHERE id = ?").get(id) as { canonical_name: string } | undefined)?.canonical_name ?? `entity ${id}`;

/** Every name an entity goes by: its canonical name and aliases. */
function namesOf(db: DatabaseSync, id: number): string[] {
  const aliases = (db.prepare("SELECT alias FROM entity_alias WHERE entity_id = ? ORDER BY normalised_alias").all(id) as { alias: string }[]).map((row) => row.alias);
  return [...new Set([entityName(db, id), ...aliases])];
}

function sourcesOf(db: DatabaseSync, factId: number): ReviewSource[] {
  return (db.prepare(`SELECT s.episode_id, s.quoted_span, e.occurred_at, e.principal FROM fact_source s JOIN episode e ON e.id = s.episode_id
    WHERE s.fact_id = ? ORDER BY e.occurred_at, s.episode_id, s.span_start`).all(factId) as { episode_id: number; quoted_span: string; occurred_at: number; principal: string }[])
    .map((row) => ({ episodeId: Number(row.episode_id), at: Number(row.occurred_at), principal: row.principal, span: row.quoted_span }));
}

function reviewFact(db: DatabaseSync, row: FactRow): ReviewFact {
  const peer = isPeer(row.scope) ? row.scope : undefined;
  return {
    id: row.id, scope: row.scope, status: row.status, sensitivity: row.sensitivity, statement: row.statement,
    subject: entityName(db, row.subject_entity_id), predicate: row.predicate,
    object: row.object_literal ?? entityName(db, row.object_entity_id!), trust: row.trust,
    ...(peer ? { peer } : {}), sources: sourcesOf(db, row.id),
  };
}

const SENSITIVE_FIRST = (a: ReviewFact, b: ReviewFact) => Number(a.sensitivity === "normal") - Number(b.sensitivity === "normal") || a.id - b.id;

/** Who reads the list: the owner in person (an admin session), or a run,
 * which is always refused, whatever its role or audience: the list holds
 * personal facts and peers' words, and no role's recipe reaches all of them. */
export type ReviewViewer = "owner" | { kind: "run" | "session"; role: string; audience: readonly string[] };

/** How many items wait for the owner's review (the badge and the Needs you
 * notice): a count only, no words. */
export function reviewCount(db: DatabaseSync): number {
  const facts = (db.prepare("SELECT count(*) AS n FROM fact WHERE status = 'proposed'").get() as { n: number }).n;
  const items = (db.prepare("SELECT count(*) AS n FROM memory_review WHERE status = 'open' AND kind IN ('merge_entities', 'conflict')").get() as { n: number }).n;
  return Number(facts) + Number(items);
}

/** What waits for the owner. Refused to anyone but the owner in person. */
export function reviewList(db: DatabaseSync, viewer: ReviewViewer): KnowledgeReviewResponse {
  if (viewer !== "owner") throw new KnowledgeReviewError("owner_only", "Only the owner reviews what knowledge proposes, from Settings.");
  const proposed = (db.prepare(`SELECT ${FACT_COLUMNS} FROM fact WHERE status = 'proposed' ORDER BY scope, id`).all() as unknown as FactRow[])
    .map((row) => reviewFact(db, { ...row, id: Number(row.id), subject_entity_id: Number(row.subject_entity_id), object_entity_id: row.object_entity_id === null ? null : Number(row.object_entity_id) }));
  const byScope = new Map<string, ReviewFact[]>();
  for (const fact of proposed) byScope.set(fact.scope, [...(byScope.get(fact.scope) ?? []), fact]);
  const scopes = [...byScope.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([scope, facts]) => ({ scope, facts: facts.sort(SENSITIVE_FIRST) }));

  const items = db.prepare("SELECT id, kind, payload_json FROM memory_review WHERE status = 'open' AND kind IN ('merge_entities', 'conflict') ORDER BY id").all() as
    { id: number; kind: "merge_entities" | "conflict"; payload_json: string }[];
  const merges: ReviewMerge[] = [];
  const conflicts: ReviewConflict[] = [];
  for (const item of items) {
    const payload = JSON.parse(item.payload_json) as { entityIds?: number[]; scope?: string; factIds?: number[] };
    if (item.kind === "merge_entities") {
      merges.push({
        reviewId: Number(item.id), scope: payload.scope ?? "",
        entities: (payload.entityIds ?? []).map((id) => {
          const row = db.prepare("SELECT kind FROM entity WHERE id = ?").get(id) as { kind: string } | undefined;
          const facts = (db.prepare("SELECT count(*) AS n FROM fact WHERE subject_entity_id = ? OR object_entity_id = ?").get(id, id) as { n: number }).n;
          const [name, ...aliases] = namesOf(db, id);
          return { id, kind: row?.kind ?? "unknown", name: name!, aliases, facts: Number(facts) };
        }),
      });
    } else {
      conflicts.push({ reviewId: Number(item.id), facts: (payload.factIds ?? []).map((id) => reviewFact(db, factRow(db, id))) });
    }
  }
  return { count: reviewCount(db), scopes, merges, conflicts };
}

export interface KnowledgeReview {
  acceptFact(factId: number): void;
  rejectFact(factId: number): void;
  /** Returns the owner's new fact. */
  editFact(factId: number, edit: { statement: string; object?: string }): number;
  acceptMerge(reviewId: number, into: number): void;
  rejectItem(reviewId: number): void;
  /** `keep`: one of the item's facts, or "both". */
  resolveConflict(reviewId: number, keep: number | "both"): void;
}

export function createKnowledgeReview(db: DatabaseSync, store: KnowledgeStore): KnowledgeReview {
  const proposedFact = (id: number) => {
    const row = factRow(db, id);
    if (row.status !== "proposed") throw new KnowledgeReviewError("invalid", `Fact ${id} is ${row.status}, not waiting for review.`);
    return row;
  };
  const openItem = (id: number, kind?: "merge_entities" | "conflict") => {
    const row = db.prepare("SELECT kind, status, payload_json FROM memory_review WHERE id = ?").get(id) as { kind: string; status: string; payload_json: string } | undefined;
    if (!row) throw new KnowledgeReviewError("not_found", `There is no review item ${id}.`);
    if (row.status !== "open") throw new KnowledgeReviewError("invalid", `Review item ${id} is already ${row.status}.`);
    if (kind && row.kind !== kind) throw new KnowledgeReviewError("invalid", `Review item ${id} is a ${row.kind} item.`);
    return { kind: row.kind, payload: JSON.parse(row.payload_json) as { entityIds?: number[]; factIds?: number[] } };
  };

  /** Retract `row` and never infer it again under any name it goes by. */
  const reject = (row: FactRow, why: string) => retractForGood(db, store, row.id, why);

  return {
    acceptFact(factId) {
      inTransaction(db, () => {
        proposedFact(factId);
        store.setStatus(factId, "active", OWNER);
      });
    },

    rejectFact(factId) {
      inTransaction(db, () => reject(proposedFact(factId), "Rejected by the owner in review"));
    },

    editFact(factId, edit) {
      const statement = edit.statement.replace(/\s+/g, " ").trim();
      if (!statement) throw new KnowledgeReviewError("invalid", "An edited fact needs its sentence.");
      return inTransaction(db, () => {
        const row = proposedFact(factId);
        const audience = (db.prepare("SELECT principal FROM fact_audience WHERE fact_id = ? ORDER BY principal").all(factId) as { principal: string }[]).map((entry) => entry.principal);
        const sources = (db.prepare("SELECT episode_id, quoted_span, span_start, span_end FROM fact_source WHERE fact_id = ? ORDER BY episode_id, span_start").all(factId) as
          { episode_id: number; quoted_span: string; span_start: number; span_end: number }[])
          .map((source) => ({ episodeId: Number(source.episode_id), quotedSpan: source.quoted_span, start: Number(source.span_start), end: Number(source.span_end) }));
        const object = edit.object?.trim()
          ? { literal: edit.object.trim() }
          : row.object_literal !== null ? { literal: row.object_literal } : { entityId: row.object_entity_id! };
        const owned = store.addFact({
          subjectEntityId: row.subject_entity_id, predicate: row.predicate, object, statement, scope: row.scope, audience,
          validFrom: row.valid_from, status: "active", confidence: 1, sensitivity: row.sensitivity, trust: "owner",
        }, sources, OWNER);
        // What the proposal was to replace, the owner's fact replaces.
        const pending = db.prepare("SELECT id FROM fact WHERE superseded_by = ? AND status = 'active' AND valid_to IS NULL ORDER BY id").all(factId) as { id: number }[];
        for (const { id } of pending) store.supersede(Number(id), owned, OWNER);
        store.setStatus(factId, "superseded", OWNER, { supersededBy: owned });
        return owned;
      });
    },

    acceptMerge(reviewId, into) {
      inTransaction(db, () => {
        const { payload } = openItem(reviewId, "merge_entities");
        const ids = payload.entityIds ?? [];
        if (!ids.includes(into)) throw new KnowledgeReviewError("invalid", `Entity ${into} is not one of this item's.`);
        store.mergeEntities(ids.filter((id) => id !== into), into, OWNER);
        store.resolveReview(reviewId, "accepted", OWNER, { into });
      });
    },

    rejectItem(reviewId) {
      inTransaction(db, () => {
        openItem(reviewId);
        store.resolveReview(reviewId, "rejected", OWNER);
      });
    },

    resolveConflict(reviewId, keep) {
      inTransaction(db, () => {
        const { payload } = openItem(reviewId, "conflict");
        const ids = payload.factIds ?? [];
        if (keep === "both") {
          for (const id of ids) if (factRow(db, id).status === "proposed") store.setStatus(id, "active", OWNER);
          store.resolveReview(reviewId, "accepted", OWNER, { keep: "both" });
          return;
        }
        if (!ids.includes(keep) || ids.length !== 2) throw new KnowledgeReviewError("invalid", `Fact ${keep} is not one of this item's two facts.`);
        const [older, newer] = ids as [number, number];
        if (keep === newer) {
          if (factRow(db, newer).status === "proposed") store.setStatus(newer, "active", OWNER);
          store.supersede(older, newer, OWNER);
        } else {
          reject(factRow(db, newer), "The owner kept the earlier fact in a conflict");
        }
        store.resolveReview(reviewId, "accepted", OWNER, { keep });
      });
    },
  };
}
