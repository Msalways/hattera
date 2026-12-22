// K-05: the predicate vocabulary (hattera.db 0051), as extraction reads it,
// with the vocabularies and scopes of memory eval fix M7 (0075), and the
// fingerprint a "never infer this again" row matches (K-15 writes
// those rows; extraction checks them).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { normaliseName } from "./store.ts";

export interface Predicate {
  name: string;
  cardinality: "one" | "many";
  meaning: string;
  /** The vocabulary it was registered with (0075): `core` for the 0051 seed. */
  vocabulary: string;
  /** The scope kinds its facts belong in (`project`, `personal`, ...), or
   * null when it fits every scope. */
  scopes: string[] | null;
}

/** An owner's explicit standing instruction (0092): its value and statement
 * are the owner's own words for that one rule, verbatim (extract.ts). */
export const STANDING_RULE = "standing_rule";

/** The kind of a scope: `project` for `project:tidepool`. */
export const scopeKind = (scope: string) => scope.split(":", 1)[0]!;

/** Whether a fact with this predicate may be filed in `scope`. */
export const fitsScope = (predicate: Pick<Predicate, "scopes">, scope: string) => predicate.scopes === null || predicate.scopes.includes(scopeKind(scope));

/** The predicate registry (0051, vocabularies and scopes 0075), by name: a
 * fixed order, so the prompt that lists them is byte-identical from job to
 * job. With `scopes`, only the predicates that fit at least one of those
 * scopes, the vocabulary a job in them is offered. */
export function readPredicates(db: DatabaseSync, scopes?: readonly string[]): Predicate[] {
  const rows = db.prepare(`SELECT p.name, p.cardinality, p.meaning, p.vocabulary,
      (SELECT json_group_array(s.scope_kind) FROM (SELECT scope_kind FROM knowledge_predicate_scope WHERE predicate = p.name ORDER BY scope_kind) s) AS kinds,
      EXISTS (SELECT 1 FROM knowledge_predicate_scope WHERE predicate = p.name) AS scoped
    FROM knowledge_predicate p ORDER BY p.name`).all() as unknown as { name: string; cardinality: "one" | "many"; meaning: string; vocabulary: string; kinds: string; scoped: number }[];
  const predicates = rows.map((row): Predicate => ({
    name: row.name, cardinality: row.cardinality, meaning: row.meaning, vocabulary: row.vocabulary, scopes: row.scoped ? JSON.parse(row.kinds) as string[] : null,
  }));
  return scopes ? predicates.filter((predicate) => scopes.some((scope) => fitsScope(predicate, scope))) : predicates;
}

/** What a never_infer row matches: subject, predicate and object, each in
 * normalised form, so the same claim in other words of case and spacing is
 * still the same claim. */
export function factFingerprint(subject: string, predicate: string, object: string): string {
  return createHash("sha256").update(`${normaliseName(subject)}\u0000${predicate}\u0000${normaliseName(object)}`).digest("hex");
}
