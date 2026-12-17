// K-05: the predicate vocabulary (hattera.db 0051), as extraction reads it,
// and the fingerprint a "never infer this again" row matches (K-15 writes
// those rows; extraction checks them).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { normaliseName } from "./store.ts";

export interface Predicate {
  name: string;
  cardinality: "one" | "many";
  meaning: string;
}

/** Every predicate, by name: a fixed order, so the prompt that lists them
 * is byte-identical from job to job. */
export function readPredicates(db: DatabaseSync): Predicate[] {
  return (db.prepare("SELECT name, cardinality, meaning FROM knowledge_predicate ORDER BY name").all() as unknown as Predicate[])
    .map((row) => ({ name: row.name, cardinality: row.cardinality, meaning: row.meaning }));
}

/** What a never_infer row matches: subject, predicate and object, each in
 * normalised form, so the same claim in other words of case and spacing is
 * still the same claim. */
export function factFingerprint(subject: string, predicate: string, object: string): string {
  return createHash("sha256").update(`${normaliseName(subject)}\u0000${predicate}\u0000${normaliseName(object)}`).digest("hex");
}
