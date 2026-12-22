// Benchmark fix F2: standing rules held for a project that was not
// registered when the owner gave them (extract.ts) move into the project's
// scope when it is registered, so a project's rules have one home.
//
// A fact's scope never changes in place (0047), so each held rule is filed
// again in the project's scope by the store (adoptHeldRule: the same words,
// sources, audience, trust, sensitivity, confidence, terms and status) and
// the held fact is superseded by that copy: its history stays, and a later
// change to the rule, filed in the project's scope, meets it there through
// the change-over-time check (K-06). A held rule names its project by the
// name the owner gave; it moves to the project registered under that name
// (case and spacing aside), and to no other; when two registered projects
// share that name it stays held, and the ledger says why. A rule still waiting for the
// owner's review moves as it is, and waits there; a held rule that becomes
// active after its project was registered is moved by the store itself.
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import { HELD_RULES_SCOPE, normaliseName, STANDING_RULE, type KnowledgeActor, type KnowledgeStore } from "./store.ts";

export const HELD_RULES_ACTOR: KnowledgeActor = "system:knowledge-extract";

/** Move the held standing rules that name `project` into its scope, oldest
 * first, active and waiting for review alike. Returns the new facts' ids.
 * In the caller's transaction, or its own. */
export function adoptHeldRules(db: DatabaseSync, store: Pick<KnowledgeStore, "adoptHeldRule">, project: { id: string; name: string }): number[] {
  return inTransaction(db, () => {
    const held = (db.prepare(`SELECT f.id, e.canonical_name AS subject FROM fact f JOIN entity e ON e.id = f.subject_entity_id
      WHERE f.predicate = ? AND f.scope = ? AND f.status IN ('active', 'proposed') AND f.superseded_by IS NULL AND e.kind = 'project' ORDER BY f.id`)
      .all(STANDING_RULE, HELD_RULES_SCOPE) as { id: number; subject: string }[])
      .filter((row) => normaliseName(row.subject) === normaliseName(project.name));
    // The store finds the project by the same name, and keeps a rule held when two projects share it.
    return held.flatMap((row) => {
      const moved = store.adoptHeldRule(Number(row.id), HELD_RULES_ACTOR);
      return moved === null ? [] : [moved];
    });
  });
}
