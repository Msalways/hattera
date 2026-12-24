// K-14: the owner's review of what knowledge learned (KS3 option C, as the
// owner changed it on 2026-12-18): facts not yet reviewed, entity merges and
// conflicts, each with the quoted words it came from. A fact waits in one
// of two ways (memory eval fix M4):
// - in use, not yet reviewed: extraction made it active at once and left an
//   open `accept_fact` item naming it (extract.ts); it is served like any
//   active fact while it waits;
// - proposed: a sensitive fact (health, personal), or a bot's kept note; it
//   is not pinned or served beyond the owner before the owner accepts it.
//
// - Accept a fact: a proposed one becomes active through store.setStatus,
//   which also applies a pending supersede (K-06); one in use is marked
//   reviewed (its item is accepted).
// - Reject a fact: retracted, plus never_infer rows (predicates.ts
//   factFingerprint, the fingerprint extraction checks) for every name its
//   subject and object go by, so it is not learned again. A fact in use that
//   had replaced an earlier one gives that one back (store.reopenSuperseded).
// - Edit a fact: the owner's own wording becomes an active fact with the
//   same sources, and supersedes the one reviewed; an earlier fact it was to
//   replace is replaced by the owner's fact instead.
// - A merge item, accepted: the entities become one node (entity.merged_into)
//   with the one the owner picks; rejected, they stay apart. A merge is
//   undone with store.unmergeEntity.
// - A conflict item: the owner keeps one fact or both. Keeping the newer one
//   supersedes the older (activating the newer first if it was proposed);
//   keeping the older one rejects the newer and gives back what it closed;
//   keeping both reopens the older if it was closed and settles the item.
//   An item a model already decided (payload `decided`, K-06) was applied
//   at once and waits here as decided, not reviewed yet: keeping what it
//   decided settles it, anything else undoes it the same way.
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

/** Facts waiting for review: proposed, or active with an open accept_fact
 * item (in use, not yet reviewed). An item whose fact has since left use
 * (superseded, retracted) no longer counts. */
const WAITING_FACTS = `SELECT ${FACT_COLUMNS} FROM fact WHERE status = 'proposed'
  OR (status = 'active' AND id IN (SELECT x.value FROM memory_review r, json_each(r.payload_json, '$.factIds') x WHERE r.kind = 'accept_fact' AND r.status = 'open'))`;

/** The open accept_fact item that marks an active fact as not yet reviewed. */
function unreviewedItem(db: DatabaseSync, factId: number): number | null {
  const row = db.prepare(`SELECT r.id FROM memory_review r, json_each(r.payload_json, '$.factIds') x
    WHERE r.kind = 'accept_fact' AND r.status = 'open' AND x.value = ? ORDER BY r.id LIMIT 1`).get(factId) as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

/** What the review holds, as counts only, no words (the Needs you notice):
 * `waiting` waits on the owner (a proposed fact, which is not served until
 * reviewed, such as a sensitive one; an entity merge; a conflict, decided or
 * not), `unreviewed` is facts already in use the owner has not looked at. */
export interface ReviewCounts {
  waiting: number;
  unreviewed: number;
}

export function reviewCounts(db: DatabaseSync): ReviewCounts {
  const proposed = (db.prepare("SELECT count(*) AS n FROM fact WHERE status = 'proposed'").get() as { n: number }).n;
  const all = (db.prepare(`SELECT count(*) AS n FROM (${WAITING_FACTS})`).get() as { n: number }).n;
  const items = (db.prepare("SELECT count(*) AS n FROM memory_review WHERE status = 'open' AND kind IN ('merge_entities', 'conflict')").get() as { n: number }).n;
  return { waiting: Number(proposed) + Number(items), unreviewed: Number(all) - Number(proposed) };
}

/** How many items wait for the owner's review (the review's badge). */
export function reviewCount(db: DatabaseSync): number {
  const counts = reviewCounts(db);
  return counts.waiting + counts.unreviewed;
}

/** What waits for the owner. Refused to anyone but the owner in person. */
export function reviewList(db: DatabaseSync, viewer: ReviewViewer): KnowledgeReviewResponse {
  if (viewer !== "owner") throw new KnowledgeReviewError("owner_only", "Only the owner reviews what knowledge proposes, from Settings.");
  const proposed = (db.prepare(`${WAITING_FACTS} ORDER BY scope, id`).all() as unknown as FactRow[])
    .map((row) => reviewFact(db, { ...row, id: Number(row.id), subject_entity_id: Number(row.subject_entity_id), object_entity_id: row.object_entity_id === null ? null : Number(row.object_entity_id) }));
  const byScope = new Map<string, ReviewFact[]>();
  for (const fact of proposed) byScope.set(fact.scope, [...(byScope.get(fact.scope) ?? []), fact]);
  const scopes = [...byScope.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([scope, facts]) => ({ scope, facts: facts.sort(SENSITIVE_FIRST) }));

  const items = db.prepare("SELECT id, kind, payload_json FROM memory_review WHERE status = 'open' AND kind IN ('merge_entities', 'conflict') ORDER BY id").all() as
    { id: number; kind: "merge_entities" | "conflict"; payload_json: string }[];
  const merges: ReviewMerge[] = [];
  const conflicts: ReviewConflict[] = [];
  for (const item of items) {
    const payload = JSON.parse(item.payload_json) as { entityIds?: number[]; scope?: string; factIds?: number[]; decided?: ReviewConflict["decided"] };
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
      conflicts.push({ reviewId: Number(item.id), facts: (payload.factIds ?? []).map((id) => reviewFact(db, factRow(db, id))), ...(payload.decided ? { decided: payload.decided } : {}) });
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
  /** A fact waiting for review, and its "not yet reviewed" item when it is
   * already in use. */
  const waitingFact = (id: number) => {
    const row = factRow(db, id);
    const item = row.status === "active" ? unreviewedItem(db, id) : null;
    if (row.status !== "proposed" && item === null) throw new KnowledgeReviewError("invalid", `Fact ${id} is ${row.status}, not waiting for review.`);
    return { row, item };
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
        const { item } = waitingFact(factId);
        if (item === null) store.setStatus(factId, "active", OWNER);
        else store.resolveReview(item, "accepted", OWNER);
      });
    },

    rejectFact(factId) {
      inTransaction(db, () => {
        const { row, item } = waitingFact(factId);
        // In use before review, it may have replaced an earlier fact: that one holds again.
        if (item !== null) store.reopenSuperseded(factId, OWNER);
        reject(row, "Rejected by the owner in review");
        if (item !== null) store.resolveReview(item, "rejected", OWNER);
      });
    },

    editFact(factId, edit) {
      const statement = edit.statement.replace(/\s+/g, " ").trim();
      if (!statement) throw new KnowledgeReviewError("invalid", "An edited fact needs its sentence.");
      return inTransaction(db, () => {
        const { row, item } = waitingFact(factId);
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
        // What the fact in use already replaced, the owner's fact replaces now.
        if (item !== null) {
          for (const id of store.reopenSuperseded(factId, OWNER)) store.supersede(id, owned, OWNER);
          store.resolveReview(item, "accepted", OWNER, { editedInto: owned });
        }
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
          // A supersede already applied (decided, or pending) is undone for this pair only.
          if (ids.length === 2) store.reopenSuperseded(ids[1]!, OWNER, [ids[0]!]);
          for (const id of ids) if (factRow(db, id).status === "proposed") store.setStatus(id, "active", OWNER);
          store.resolveReview(reviewId, "accepted", OWNER, { keep: "both" });
          return;
        }
        if (!ids.includes(keep) || ids.length !== 2) throw new KnowledgeReviewError("invalid", `Fact ${keep} is not one of this item's two facts.`);
        const [older, newer] = ids as [number, number];
        if (keep === newer) {
          if (factRow(db, newer).status === "proposed") store.setStatus(newer, "active", OWNER);
          // Decided and applied already: the owner's keep settles it.
          const successor = (db.prepare("SELECT superseded_by FROM fact WHERE id = ?").get(older) as { superseded_by: number | null }).superseded_by;
          if (successor === null || Number(successor) !== newer) store.supersede(older, newer, OWNER);
        } else {
          // The newer fact was wrong: what it closed holds again.
          store.reopenSuperseded(newer, OWNER);
          reject(factRow(db, newer), "The owner kept the earlier fact in a conflict");
        }
        store.resolveReview(reviewId, "accepted", OWNER, { keep });
      });
    },
  };
}
