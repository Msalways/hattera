// Benchmark fix F2: standing rules held for a project that was not
// registered when the owner gave them (extract.ts) move into the project's
// scope when it is registered, so a project's rules have one home.
//
// A fact's scope never changes in place (0047), so each held rule is filed
// again in the project's scope, with the same words, sources, audience,
// trust, sensitivity, confidence and terms, and the held fact is
// superseded by it: its history stays, and a later change to the rule, filed
// in the project's scope, meets it there through the change-over-time check
// (K-06). A held rule names its project by the name the owner gave; it moves
// to the project registered under that name (case and spacing aside), and
// to no other. Only an active rule moves. A held rule still waiting for the
// owner's review (proposed: a sensitive one, or one whose words extraction
// could not locate for sure) is not moved: it stays held in the owner's work
// preferences, where its review item names it, and is not moved later when
// the owner accepts it either; the owner can restate it for the project.
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import { STANDING_RULE } from "./predicates.ts";
import { resolveEntity } from "./resolve.ts";
import { normaliseName, type FactSensitivity, type KnowledgeActor, type KnowledgeStore } from "./store.ts";
import type { KnowledgeTrust } from "../../shared/knowledge.ts";

export const HELD_RULES_ACTOR: KnowledgeActor = "system:knowledge-extract";
/** Where a rule for a project not registered yet is held. */
export const HELD_RULES_SCOPE = "work_prefs:owner";

interface HeldRow {
  id: number;
  statement: string;
  object_literal: string;
  valid_from: number | null;
  confidence: number;
  trust: KnowledgeTrust;
  sensitivity: FactSensitivity;
  subject: string;
}

/** Move the held standing rules that name `project` into its scope, oldest
 * first. Returns the new facts' ids. In the caller's transaction, or its own. */
export function adoptHeldRules(db: DatabaseSync, store: Pick<KnowledgeStore, "addEntity" | "addReview" | "addFact" | "supersede">,
  project: { id: string; name: string }): number[] {
  return inTransaction(db, () => {
    const held = (db.prepare(`SELECT f.id, f.statement, f.object_literal, f.valid_from, f.confidence, f.trust, f.sensitivity, e.canonical_name AS subject
      FROM fact f JOIN entity e ON e.id = f.subject_entity_id
      WHERE f.predicate = ? AND f.scope = ? AND f.status = 'active' AND f.superseded_by IS NULL AND e.kind = 'project' ORDER BY f.id`)
      .all(STANDING_RULE, HELD_RULES_SCOPE) as unknown as HeldRow[])
      .filter((row) => normaliseName(row.subject) === normaliseName(project.name));
    const scope = `project:${project.id}`;
    return held.map((row) => {
      const subjectEntityId = resolveEntity(db, store, { kind: "project", name: project.name, scope }, HELD_RULES_ACTOR).id;
      const audience = (db.prepare("SELECT principal FROM fact_audience WHERE fact_id = ? ORDER BY principal").all(row.id) as { principal: string }[]).map((entry) => entry.principal);
      const sources = (db.prepare("SELECT episode_id, quoted_span, span_start, span_end FROM fact_source WHERE fact_id = ? ORDER BY span_start").all(row.id) as
        { episode_id: number; quoted_span: string; span_start: number; span_end: number }[])
        .map((source) => ({ episodeId: Number(source.episode_id), quotedSpan: source.quoted_span, start: Number(source.span_start), end: Number(source.span_end) }));
      const terms = db.prepare("SELECT extractor_version, terms FROM fact_terms WHERE fact_id = ? ORDER BY extractor_version DESC LIMIT 1").get(row.id) as
        { extractor_version: string; terms: string } | undefined;
      const id = store.addFact({
        subjectEntityId, predicate: STANDING_RULE, object: { literal: row.object_literal }, statement: row.statement, scope, audience,
        validFrom: row.valid_from === null ? null : Number(row.valid_from), status: "active", confidence: row.confidence, trust: row.trust, sensitivity: row.sensitivity,
        ...(terms ? { terms: { extractorVersion: terms.extractor_version, terms: terms.terms.split("\n") } } : {}),
      }, sources, HELD_RULES_ACTOR);
      store.supersede(Number(row.id), id, HELD_RULES_ACTOR);
      return id;
    });
  });
}
