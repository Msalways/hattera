// K-06: entity resolution inside one scope, with no model call (KS11,
// knowledge-and-store 3.2 step 4). In order:
//   1. a principal (the owner, a peer) is a fixed entity of its scope, made
//      by the system the first time it is named; extraction never makes a
//      principal from a name it was told, and nothing else matches one;
//   2. the exact normalised name AND the same kind (so "Java" the language
//      and "Java" the island stay two);
//   3. an alias of an entity of the same kind;
//   4. past the entropy gate, MinHash/LSH over 3-gram shingles with Jaccard
//      0.9 or more (minhash.ts);
//   4b. with the vector search add-on on (K-19), the embedding tier: the
//      name's vector at cosine 0.95 or more to a live entity's name of the
//      same kind (the caller embeds the names first, embeddings.ts);
//   5. otherwise a new entity. When it looks like one already known (its
//      words are a part of the other's, or their shingles overlap by half or
//      more) the owner gets a merge_entities review item instead of a model
//      call deciding, so a job stays within two calls.
// Every step reads one scope only: a person in personal:owner and a person
// of the same name in peer:p1 are never the same entity.
import type { DatabaseSync } from "node:sqlite";

import { fuzzyMatches, jaccard, shingles } from "./minhash.ts";
import { normaliseName, type EntityKind, type KnowledgeActor, type KnowledgeStore } from "./store.ts";
import { dot } from "./vector-math.ts";

/** Shingle overlap from which a new entity is worth a merge review. */
export const REVIEW_JACCARD = 0.5;
/** K-19: cosine similarity from which two names are one entity. */
export const EMBEDDING_MATCH = 0.95;
/** Vectors of entity names, keyed by normalised name. */
export type NameVectors = ReadonlyMap<string, Float32Array>;
/** The system's actor for principal entities. */
export const PRINCIPAL_ACTOR: KnowledgeActor = "system:principals";

export interface EntityRef {
  kind: EntityKind;
  name: string;
  scope: string;
}

export const isPrincipalName = (name: string) => name === "owner" || /^peer:.+/.test(name);

interface Row { id: number; name: string; normalised: string }

const live = (db: DatabaseSync, scope: string, kind: string) => (db.prepare(
  "SELECT id, canonical_name AS name, normalised_name AS normalised FROM entity WHERE scope = ? AND kind = ? AND merged_into IS NULL ORDER BY id",
).all(scope, kind) as unknown as Row[]).map((row) => ({ ...row, id: Number(row.id) }));

/** The entity a reference names, by steps 1 to 4 (4b with `names`); null
 * when none matches (the caller then makes one with resolveEntity). Reads
 * only. */
export function findEntity(db: DatabaseSync, ref: EntityRef, names?: NameVectors): number | null {
  const normalised = normaliseName(ref.name);
  if (ref.kind === "principal") {
    if (!isPrincipalName(ref.name)) return null;
    const row = db.prepare("SELECT id FROM entity WHERE scope = ? AND kind = 'principal' AND normalised_name = ? AND merged_into IS NULL ORDER BY id LIMIT 1")
      .get(ref.scope, normalised) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  }
  const exact = db.prepare("SELECT id FROM entity WHERE scope = ? AND kind = ? AND normalised_name = ? AND merged_into IS NULL ORDER BY id LIMIT 1")
    .get(ref.scope, ref.kind, normalised) as { id: number } | undefined;
  if (exact) return Number(exact.id);
  const alias = db.prepare(`SELECT e.id FROM entity_alias a JOIN entity e ON e.id = a.entity_id
    WHERE e.scope = ? AND e.kind = ? AND a.normalised_alias = ? AND e.merged_into IS NULL ORDER BY e.id LIMIT 1`).get(ref.scope, ref.kind, normalised) as { id: number } | undefined;
  if (alias) return Number(alias.id);
  const rows = live(db, ref.scope, ref.kind);
  const fuzzy = fuzzyMatches(ref.name, rows)[0]?.id;
  if (fuzzy !== undefined) return fuzzy;
  const mine = names?.get(normalised);
  if (!mine) return null;
  let best: { id: number; score: number } | null = null;
  for (const row of rows) {
    const theirs = names!.get(row.normalised);
    if (!theirs) continue;
    const score = dot(mine, theirs);
    if (score >= EMBEDDING_MATCH && (!best || score > best.score)) best = { id: row.id, score };
  }
  return best?.id ?? null;
}

/** Entities a new one may be the same as: worth the owner's look. */
function lookalikes(db: DatabaseSync, ref: EntityRef, except: number): number[] {
  const words = new Set(normaliseName(ref.name).split(" "));
  const mine = shingles(ref.name);
  return live(db, ref.scope, ref.kind).filter((row) => {
    if (row.id === except) return false;
    const theirs = row.normalised.split(" ");
    const contained = [...words].every((word) => theirs.includes(word)) || theirs.every((word) => words.has(word));
    return contained || jaccard(mine, shingles(row.name)) >= REVIEW_JACCARD;
  }).map((row) => row.id);
}

/** The entity a reference names, made when none matches. A principal is
 * made by the system; anything else by `actor`, with a merge review when it
 * looks like one already known. */
export function resolveEntity(db: DatabaseSync, store: Pick<KnowledgeStore, "addEntity" | "addReview">, ref: EntityRef, actor: KnowledgeActor, names?: NameVectors): { id: number; created: boolean } {
  if (ref.kind === "principal" && !isPrincipalName(ref.name)) throw new Error(`${JSON.stringify(ref.name)} is not a principal`);
  const found = findEntity(db, ref, names);
  if (found !== null) return { id: found, created: false };
  if (ref.kind === "principal") return { id: store.addEntity({ kind: "principal", name: ref.name, scope: ref.scope }, PRINCIPAL_ACTOR), created: true };
  const id = store.addEntity({ kind: ref.kind, name: ref.name, scope: ref.scope }, actor);
  const similar = lookalikes(db, ref, id);
  if (similar.length) store.addReview("merge_entities", { entityIds: [id, ...similar], scope: ref.scope }, actor);
  return { id, created: true };
}
