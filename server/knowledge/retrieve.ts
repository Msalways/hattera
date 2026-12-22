// K-07: the one read path for knowledge (rnd/knowledge-and-store.md 3.3,
// invariant K-2; knowledge-slices K-07). The assembler (K-11, K-12) and the
// knowledge tools (K-13) call retrieve() or knowledgeGet(); nothing else
// reads facts or episodes.
//
// The keyword path needs no model and no extension (K-11):
//   1. visible set: status, validity at run.asOf, audience and scope. It is
//      a mandatory SQL fragment of every candidate query below, so a fact
//      the run's audience may not see is never ranked, never counted and
//      never written to a receipt.
//   2. ranked lists, each able to surface a fact alone: FTS5 bm25 over
//      fact_fts (statement weighted above aliases and enrichment terms), the
//      entity list (entities named in the query, then their facts), the 1 to
//      2 hop entity walk (recursive CTE with UNION and a depth cap, visibility
//      inside the CTE, so a hidden fact is never a bridge), and for an owner
//      1:1 run the legacy episodes of K-02.
//   3. reciprocal rank fusion (k = 60), boosts for owner-confirmed and pinned.
//   4. abstain with one line when the best evidence is weak, else cut at the
//      largest relative score gap (R3).
//   5. pack under budget (pack.ts) and write retrieval_receipt (K-10).
//
// Entity merges (K-14) resolve through entity.merged_into when facts are
// read: an entity and everything merged into it, either way, are one node.
//
// K-09 and K-10 (lane S) slot in here without changing callers: the run's
// audience is a field of RetrievalRun that audience.ts computes, and the
// role's searchable scopes come from searchableScopes(), a lookup in
// role_knowledge_scopes (audience.ts roleScopes).
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import {
  abstainLine, entityRef, episodeRef, estimateTokens, factRef, itemRef, packItems, renderEpisode, renderFact,
  type PackEpisode, type PackFact, type PackItem, type RetrievalBudget,
} from "./pack.ts";
import { isOwnerOnly, roleScopes } from "./audience.ts";
import { STANDING_RULE } from "./predicates.ts";
import { normaliseName } from "./store.ts";
import { similarity, type VectorIndex } from "./vector-index.ts";

export type { RetrievalBudget } from "./pack.ts";

/** The three fixed moments (3.0): session start, run start, on demand. */
export type RetrievalMoment = "pin" | "envelope" | "tool";

/** Who is asking. Every principal in `audience` will see the result, so a
 * fact is visible only if its own audience holds all of them; audience.ts
 * computes it (turnAudience, a run's stored audience). */
export interface RetrievalRun {
  kind: "run" | "session";
  id: string;
  role: string;
  audience: readonly string[];
  /** The project id the run works on, for a role's `project:{project}` scope. */
  project?: string;
  /** The bot the run belongs to: its grants, when the owner set them,
   * decide the scopes instead of the role's recipe (M8). */
  botId?: string | null;
  /** A session's earlier sessions it continues: their notes are its own. */
  carried?: readonly string[];
  /** The time facts must be valid at. */
  asOf: number;
}

export type RetrievalList = "fts" | "entity" | "walk" | "legacy" | "brief" | "vector";

export interface KnowledgeSlice {
  /** The packed lines joined by newlines: what a prompt or a tool result
   * carries. */
  text: string;
  lines: string[];
  /** Refs served in full, `f:<id>` and `ep:<id>`, in packed order. */
  served: string[];
  /** Refs left out for the budget; named by the pointer lines. */
  overflow: string[];
  abstained: boolean;
  tokens: number;
  receiptId: number;
  /** Candidate ids per ranked list, best first (facts, or episodes for the
   * legacy list). */
  candidates: Record<RetrievalList, number[]>;
  /** Facts the result would have served that the session already has
   * (RetrieveOptions.served), in ranked order. */
  repeated: number[];
}

export interface RetrieveOptions {
  /** Facts at most this many hops from a named entity (1 or 2; default 2). */
  hops?: 1 | 2;
  now?: () => number;
  /** Fact ids a brief named (R7, K-12): served first when the run may see
   * them, dropped silently when it may not. The receipt counts the dropped
   * ones without naming them, so a hidden id never reaches a receipt. */
  include?: readonly number[];
  /** Brief refs that named no fact at all; counted with the dropped ones. */
  unresolved?: number;
  /** Facts the session already has (R4, K-13): ranked as usual, but not
   * packed again; the slice lists them in `repeated` to name by id. */
  served?: ReadonlySet<number>;
  /** K-19: the query's vector, when the vector search add-on is on. Adds
   * the nearest visible facts as a third ranked list. Without it the
   * result is exactly the keyword path's. */
  vector?: QueryVector;
}

/** The query embedded by the add-on, and the index to search with it. */
export interface QueryVector {
  index: VectorIndex;
  vector: Float32Array;
  /** The model the vector was made with: only its vectors are compared. */
  modelId: string;
}

/** The principal id of the owner. */
export const OWNER = "owner";
/** Reciprocal rank fusion constant (3.3 step 4; not Graphiti's k = 1). */
export const RRF_K = 60;
/** Rows each ranked list contributes. */
export const LIST_LIMIT = 50;
/** bm25 column weights: statement, subject aliases, enrichment terms. */
export const FTS_WEIGHTS = [3, 1.5, 1] as const;
/** An active fact the owner said or accepted (trust owner, or a ledger row
 * of the owner setting it active). */
export const CONFIRMED_BOOST = 1.25;
export const PINNED_BOOST = 1.1;
/** Abstain when no candidate covers at least this share of the query's
 * content words (R3). Tuned on the keyword path by K-08. */
export const ABSTAIN_BELOW = 0.34;
/** Cut at the largest relative gap between consecutive fused scores only
 * when that gap is wider than this (R3). Tuned by K-08. */
export const CUT_MIN_GAP = 0.5;
/** A4: a fact that superseded another within this window says what it was. */
export const CHANGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Rows the entity walk may visit; it stops early on a hub. */
const WALK_ROW_CAP = 2000;
/** Facts the pinned core considers at most (K-11). */
const PINNED_CANDIDATE_LIMIT = 500;
/** Key facts (memory eval fix M5): who the owner is, where they live and
 * work, their family, their health. The pinned core keeps them ahead of
 * newer everyday facts, so an old key fact is not cut for the budget. */
export const CORE_PREDICATES: readonly string[] = [
  "preferred_name", "born_on", "timezone", "lives_in", "works_at", "has_role", "reports_to", "partner_of", "family_of", "allergic_to", "doctor_of", "diet",
];
/** K-19: a vector hit counts as evidence (against ABSTAIN_BELOW) by its
 * cosine similarity, but only from this similarity up. Tuned by K-08's
 * "plus vectors" arm with the real model. */
export const VECTOR_EVIDENCE_MIN = 0.5;
/** Merge chains longer than this are not followed. */
const MERGE_DEPTH_CAP = 8;
const MAX_QUERY_TERMS = 32;
const MAX_NAME_WORDS = 5;

const STOPWORDS = new Set(
  ("a about after all also am an and any are as at be been before being but by can could did do does doing done for from had has have " +
    "he her here hers him his how i if in into is it its me mine my myself no not now of on or our ours out over she should so some " +
    "than that the their theirs them then there these they this those to too under up us was we were what when where which while who " +
    "whom whose why will with would you your yours").split(" "),
);

export class RetrievalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetrievalError";
  }
}

/** Lower case, diacritics removed, split on anything but letters and
 * digits: the unicode61 tokenizer's view of the text. */
export function tokenize(text: string): string[] {
  return (text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** The query's content words, in order, once each. */
export function queryTerms(query: string): string[] {
  const terms: string[] = [];
  for (const token of tokenize(query)) {
    if (STOPWORDS.has(token) || terms.includes(token)) continue;
    terms.push(token);
    if (terms.length === MAX_QUERY_TERMS) break;
  }
  return terms;
}

/** Word runs of the query that could name an entity, in the form entity
 * names and aliases are stored in (store.ts normaliseName). */
function nameCandidates(query: string): string[] {
  const words = query.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'.-]*/gu) ?? [];
  const grams = new Set<string>();
  for (let start = 0; start < words.length; start += 1) {
    for (let length = 1; length <= MAX_NAME_WORDS && start + length <= words.length; length += 1) {
      const slice = words.slice(start, start + length);
      if (slice.every((word) => STOPWORDS.has(word.replace(/['.-]+$/, "")))) continue;
      grams.add(normaliseName(slice.join(" ")));
      const trimmed = normaliseName(slice.join(" ").replace(/['.-]+$/, "").replace(/'s$/, ""));
      if (trimmed) grams.add(trimmed);
    }
  }
  return [...grams].sort();
}

/** The scopes a run may search, as exact scopes or `<kind>:*` prefixes:
 * its bot's grants when the owner set them (M8), else its role's recipe for
 * its audience (role_knowledge_scopes, the 3.4 matrix). A role with no
 * recipe searches nothing; personal and legacy scopes never reach an
 * audience that is not exactly the owner. */
export function searchableScopes(db: DatabaseSync, run: RetrievalRun): string[] {
  return roleScopes(db, run).searchable;
}

interface Visibility {
  audience: string[];
  /** The searchable scope patterns (searchableScopes). */
  patterns: string[];
  /** The scopes in the store that the patterns match, exactly. */
  scopes: string[];
  /** Of those, the scopes whose sensitive facts the run may read (M8). */
  sensitive: string[];
  asOf: number;
  ownerOnly: boolean;
  /** The project the reader works in, which a fact's label is read
   * against (pack.ts scopeLabel). */
  project: string | null;
}

const matchesPattern = (scope: string, pattern: string) =>
  pattern.endsWith("*") ? scope.startsWith(pattern.slice(0, -1)) : scope === pattern;

/** Every scope in use, by a loose index scan per table (one probe per
 * distinct scope, not a pass over every row). */
function scopesInUse(db: DatabaseSync): string[] {
  const scopes = new Set<string>();
  for (const table of ["fact", "episode", "entity"]) {
    const rows = db.prepare(`
      WITH RECURSIVE s(scope) AS (
        SELECT min(scope) FROM ${table}
        UNION ALL
        SELECT (SELECT min(scope) FROM ${table} WHERE scope > s.scope) FROM s WHERE s.scope IS NOT NULL
      )
      SELECT scope FROM s WHERE scope IS NOT NULL`).all() as { scope: string }[];
    for (const row of rows) scopes.add(row.scope);
  }
  return [...scopes].sort();
}

function visibilityOf(db: DatabaseSync, run: RetrievalRun): Visibility {
  if (run.kind !== "run" && run.kind !== "session") throw new RetrievalError(`Unknown run kind ${JSON.stringify(run.kind)}.`);
  if (!run.id) throw new RetrievalError("A retrieval names its run or session.");
  const audience = [...new Set(run.audience)].sort();
  if (audience.length === 0 || audience.some((principal) => typeof principal !== "string" || principal.length === 0)) {
    throw new RetrievalError("A retrieval names every principal in its audience; an empty audience sees nothing and is refused.");
  }
  if (!Number.isFinite(run.asOf)) throw new RetrievalError("A retrieval names the time facts must be valid at.");
  const granted = roleScopes(db, { ...run, audience });
  const patterns = granted.searchable;
  const scopes = scopesInUse(db).filter((scope) => patterns.some((pattern) => matchesPattern(scope, pattern)));
  const sensitive = scopes.filter((scope) => granted.sensitive.some((pattern) => matchesPattern(scope, pattern)));
  return { audience, patterns, scopes, sensitive, asOf: run.asOf, ownerOnly: isOwnerOnly(audience), project: run.project ?? null };
}

/** Named parameters every visibility fragment reads. */
const visibilityParams = (visible: Visibility): Record<string, SQLInputValue> => ({
  vis_audience: JSON.stringify(visible.audience),
  vis_scopes: JSON.stringify(visible.scopes),
  vis_sensitive: JSON.stringify(visible.sensitive),
  vis_as_of: visible.asOf,
  vis_owner_only: visible.ownerOnly ? 1 : 0,
});

/** Only the named parameters a statement uses: node:sqlite refuses any
 * other. */
function bound(sql: string, params: Record<string, SQLInputValue>): Record<string, SQLInputValue> {
  return Object.fromEntries(Object.entries(params).filter(([name]) => new RegExp(`\\$${name}\\b`).test(sql)));
}

/** Prepare `sql` and bind the visibility parameters it reads plus `params`. */
function visibleQuery(db: DatabaseSync, visible: Visibility, sql: string, params: Record<string, SQLInputValue> = {}) {
  const statement = db.prepare(sql);
  const values = bound(sql, { ...visibilityParams(visible), ...params });
  return { all: () => statement.all(values), get: () => statement.get(values) };
}

/** `column` is one of the visible scopes: an uncorrelated IN list, which
 * SQLite builds once per statement. */
const scopeIn = (column: string) => `${column} IN (SELECT value FROM json_each($vis_scopes))`;

/** Audience and scope only: also used for a superseded fact's old value. */
const factAudienceAndScope = (f: string) => `(${scopeIn(`${f}.scope`)}
  AND NOT EXISTS (SELECT 1 FROM json_each($vis_audience) a
    WHERE NOT EXISTS (SELECT 1 FROM fact_audience fa WHERE fa.fact_id = ${f}.id AND fa.principal = a.value)))`;

/** The visible set (3.3 step 1). Proposed facts only for an audience of
 * exactly the owner; a sensitive fact only in a scope granted with its
 * sensitive facts (M8). */
const visibleFact = (f: string) => `((${f}.status = 'active' OR (${f}.status = 'proposed' AND $vis_owner_only = 1))
  AND (${f}.valid_from IS NULL OR ${f}.valid_from <= $vis_as_of)
  AND (${f}.valid_to IS NULL OR ${f}.valid_to > $vis_as_of)
  AND (${f}.sensitivity = 'normal' OR ${f}.scope IN (SELECT value FROM json_each($vis_sensitive)))
  AND ${factAudienceAndScope(f)})`;

const visibleEpisode = (e: string) => `(length(${e}.text) > 0 AND ${scopeIn(`${e}.scope`)}
  AND NOT EXISTS (SELECT 1 FROM json_each($vis_audience) a
    WHERE NOT EXISTS (SELECT 1 FROM episode_audience ea WHERE ea.episode_id = ${e}.id AND ea.principal = a.value)))`;

const ftsMatch = (terms: readonly string[]) => terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");

interface Ranked { id: number; score: number }

function ftsList(db: DatabaseSync, visible: Visibility, terms: readonly string[]): Ranked[] {
  if (terms.length === 0) return [];
  const rows = visibleQuery(db, visible, `
    SELECT f.id AS id, bm25(fact_fts, ${FTS_WEIGHTS.join(", ")}) AS score
    FROM fact_fts JOIN fact f ON f.id = fact_fts.rowid
    WHERE fact_fts MATCH $match AND ${visibleFact("f")}
    ORDER BY score, f.id LIMIT ${LIST_LIMIT}`, { match: ftsMatch(terms) }).all() as { id: number; score: number }[];
  return rows.map((row) => ({ id: row.id, score: -row.score }));
}

function legacyList(db: DatabaseSync, visible: Visibility, terms: readonly string[]): Ranked[] {
  if (terms.length === 0 || !visible.ownerOnly) return [];
  const rows = visibleQuery(db, visible, `
    SELECT e.id AS id, bm25(episode_fts) AS score
    FROM episode_fts JOIN episode e ON e.id = episode_fts.rowid
    WHERE episode_fts MATCH $match AND e.scope GLOB 'legacy:?*' AND ${visibleEpisode("e")}
    ORDER BY score, e.id LIMIT ${LIST_LIMIT}`, { match: ftsMatch(terms) }).all() as { id: number; score: number }[];
  return rows.map((row) => ({ id: row.id, score: -row.score }));
}

/** K-19: the nearest visible facts to the query's vector, under the same
 * visibility fragment as every other list. */
function vectorList(visible: Visibility, query: QueryVector): (Ranked & { similarity: number })[] {
  return query.index.knn(query.vector, LIST_LIMIT, query.modelId, { sql: visibleFact("f"), params: visibilityParams(visible), scopes: visible.scopes })
    .map((hit) => ({ id: hit.id, score: -hit.distance, similarity: similarity(hit.distance) }));
}

/** Entities the query names, by name or alias, in the searchable scopes. */
function namedEntities(db: DatabaseSync, visible: Visibility, query: string): { id: number; gram: string }[] {
  const grams = nameCandidates(query);
  if (grams.length === 0) return [];
  return visibleQuery(db, visible, `
    SELECT e.id AS id, e.normalised_name AS gram FROM entity e
      WHERE e.normalised_name IN (SELECT value FROM json_each($grams)) AND ${scopeIn("e.scope")}
    UNION
    SELECT e.id AS id, a.normalised_alias AS gram FROM entity_alias a JOIN entity e ON e.id = a.entity_id
      WHERE a.normalised_alias IN (SELECT value FROM json_each($grams)) AND ${scopeIn("e.scope")}
    ORDER BY id, gram`, { grams: JSON.stringify(grams) }).all() as { id: number; gram: string }[];
}

interface EntityHit { id: number; hop: number; seeds: number; subjectSeed: number }

/** The entity list (hop 1: facts about a named entity) and the walk (hop 2:
 * facts about an entity one visible fact away), by one recursive CTE. */
function entityLists(db: DatabaseSync, visible: Visibility, seeds: readonly number[], hops: 1 | 2): { entity: Ranked[]; walk: Ranked[] } {
  if (seeds.length === 0) return { entity: [], walk: [] };
  const rows = visibleQuery(db, visible, `
    WITH RECURSIVE reach(entity_id, depth, merges) AS (
      SELECT value, 0, 0 FROM json_each($seeds)
      UNION
      SELECT e.merged_into, r.depth, r.merges + 1 FROM reach r JOIN entity e ON e.id = r.entity_id
        WHERE e.merged_into IS NOT NULL AND r.merges < ${MERGE_DEPTH_CAP}
      UNION
      SELECT e.id, r.depth, r.merges + 1 FROM reach r JOIN entity e ON e.merged_into = r.entity_id
        WHERE r.merges < ${MERGE_DEPTH_CAP}
      UNION
      SELECT f.object_entity_id, r.depth + 1, 0 FROM reach r JOIN fact f ON f.subject_entity_id = r.entity_id
        WHERE r.depth + 1 < $hops AND f.object_entity_id IS NOT NULL AND ${visibleFact("f")}
      UNION
      SELECT f.subject_entity_id, r.depth + 1, 0 FROM reach r JOIN fact f ON f.object_entity_id = r.entity_id
        WHERE r.depth + 1 < $hops AND ${visibleFact("f")}
      LIMIT ${WALK_ROW_CAP}
    ),
    nearest AS (SELECT entity_id, min(depth) AS depth FROM reach GROUP BY entity_id),
    seed_group AS (SELECT entity_id FROM nearest WHERE depth = 0),
    touch AS (
      SELECT f.id AS fact_id, n.depth AS depth, 1 AS as_subject FROM nearest n JOIN fact f ON f.subject_entity_id = n.entity_id WHERE ${visibleFact("f")}
      UNION ALL
      SELECT f.id, n.depth, 0 FROM nearest n JOIN fact f ON f.object_entity_id = n.entity_id WHERE ${visibleFact("f")}
    )
    SELECT fact_id AS id, min(depth) + 1 AS hop,
      (SELECT count(*) FROM fact f WHERE f.id = fact_id AND f.subject_entity_id IN (SELECT entity_id FROM seed_group))
        + (SELECT count(*) FROM fact f WHERE f.id = fact_id AND f.object_entity_id IN (SELECT entity_id FROM seed_group)) AS seeds,
      (SELECT count(*) FROM fact f WHERE f.id = fact_id AND f.subject_entity_id IN (SELECT entity_id FROM seed_group)) AS subject_seed
    FROM touch GROUP BY fact_id
    ORDER BY hop, seeds DESC, subject_seed DESC, fact_id`, { seeds: JSON.stringify(seeds), hops }).all() as unknown as
    { id: number; hop: number; seeds: number; subject_seed: number }[];
  const hits: EntityHit[] = rows.map((row) => ({ id: row.id, hop: row.hop, seeds: row.seeds, subjectSeed: row.subject_seed }));
  return {
    entity: hits.filter((hit) => hit.hop === 1).slice(0, LIST_LIMIT).map((hit) => ({ id: hit.id, score: hit.seeds })),
    walk: hits.filter((hit) => hit.hop > 1 && hit.hop <= hops).slice(0, LIST_LIMIT).map((hit) => ({ id: hit.id, score: hit.hop })),
  };
}

interface FactRow {
  id: number; subject_entity_id: number; object_entity_id: number | null; statement: string; scope: string;
  valid_from: number | null; recorded_at: number; status: string; pinned: number; trust: string; confirmed: number;
  indexed: string | null;
}

/** The details of candidate facts, still under the visibility filter. */
function factRows(db: DatabaseSync, visible: Visibility, ids: readonly number[]): Map<number, FactRow> {
  if (ids.length === 0) return new Map();
  const rows = visibleQuery(db, visible, `
    SELECT f.id, f.subject_entity_id, f.object_entity_id, f.statement, f.scope, f.valid_from, f.recorded_at, f.status, f.pinned, f.trust,
      (f.status = 'active' AND (f.trust = 'owner' OR EXISTS (SELECT 1 FROM knowledge_ledger l WHERE l.target_kind = 'fact' AND l.target_id = CAST(f.id AS TEXT)
        AND l.action = 'fact.status' AND l.actor = 'owner' AND json_extract(l.detail_json, '$.to') = 'active'))) AS confirmed,
      (SELECT s.statement || ' ' || s.aliases || ' ' || s.terms FROM fact_fts_source s WHERE s.id = f.id) AS indexed
    FROM fact f WHERE f.id IN (SELECT value FROM json_each($ids)) AND ${visibleFact("f")}`, { ids: JSON.stringify(ids) }).all() as unknown as FactRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

interface EpisodeRow { id: number; occurred_at: number; text: string }

function episodeRows(db: DatabaseSync, visible: Visibility, ids: readonly number[]): Map<number, EpisodeRow> {
  if (ids.length === 0) return new Map();
  const rows = visibleQuery(db, visible, `SELECT e.id, e.occurred_at, e.text FROM episode e WHERE e.id IN (SELECT value FROM json_each($ids)) AND ${visibleEpisode("e")}`, { ids: JSON.stringify(ids) }).all() as unknown as EpisodeRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

/** An entity after merges: the end of its merged_into chain. */
function rootEntity(db: DatabaseSync, id: number): { id: number; name: string } {
  const row = db.prepare(`
    WITH RECURSIVE up(id, merged_into, name, depth) AS (
      SELECT id, merged_into, canonical_name, 0 FROM entity WHERE id = $id
      UNION ALL
      SELECT e.id, e.merged_into, e.canonical_name, u.depth + 1 FROM up u JOIN entity e ON e.id = u.merged_into WHERE u.depth < ${MERGE_DEPTH_CAP}
    )
    SELECT id, name FROM up ORDER BY depth DESC LIMIT 1`).get({ id }) as { id: number; name: string };
  return row;
}

/** A4: the value a fact replaced, if it replaced one inside the change
 * window and the run's audience may see the old fact too. */
function wasValue(db: DatabaseSync, visible: Visibility, fact: FactRow): PackFact["was"] {
  const since = fact.valid_from ?? fact.recorded_at;
  if (visible.asOf - since > CHANGE_WINDOW_MS) return null;
  const old = visibleQuery(db, visible, `
    SELECT p.object_literal AS literal, p.object_entity_id AS entity_id, coalesce(p.valid_to, p.retired_at) AS until
    FROM fact p WHERE p.superseded_by = $id AND p.status = 'superseded' AND ${factAudienceAndScope("p")}
    ORDER BY until DESC, p.id DESC LIMIT 1`, { id: fact.id }).get() as
    { literal: string | null; entity_id: number | null; until: number | null } | undefined;
  if (!old) return null;
  const value = old.literal ?? (old.entity_id === null ? "" : rootEntity(db, old.entity_id).name);
  return value ? { value, until: old.until } : null;
}

/** A3: an open, undecided conflict review naming this fact and another the
 * run's audience may see; `outdated` when this fact is the older of the two
 * (the payload lists `factIds` as [older, newer], K-06 writes it), so its
 * value is possibly outdated. A conflict a model decided (`decided`) is not
 * disputed: it waits for the owner's review, unmarked. A conflict with a
 * hidden fact is not marked, so the mark never reveals that the hidden fact
 * exists. */
function conflictMark(db: DatabaseSync, visible: Visibility, id: number): { conflict: boolean; outdated: boolean } {
  const row = visibleQuery(db, visible, `
    SELECT mine.key = 0 AS older FROM memory_review r, json_each(r.payload_json, '$.factIds') mine, json_each(r.payload_json, '$.factIds') other
      JOIN fact f ON f.id = other.value
    WHERE r.kind = 'conflict' AND r.status = 'open' AND json_extract(r.payload_json, '$.decided') IS NULL
      AND mine.value = $id AND other.value <> $id AND ${visibleFact("f")}
    ORDER BY older DESC LIMIT 1`, { id }).get() as { older: number } | undefined;
  return { conflict: row !== undefined, outdated: row?.older === 1 };
}

/** The id format Hattera gives a project (hdb/ulid.ts). */
const PROJECT_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** A project fact's project as its line names it: its name from the
 * registry when the line is written ("<id> (removed)" for a registered
 * project's id the registry no longer holds; none for a scope that never
 * named a registered project), and whether it is not the reader's. */
function factProject(db: DatabaseSync, visible: Visibility, scope: string): PackFact["project"] | undefined {
  if (!scope.startsWith("project:")) return undefined;
  const id = scope.slice("project:".length);
  const row = db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as { name: string } | undefined;
  return { name: row?.name ?? (PROJECT_ID.test(id) ? `${id} (removed)` : null), other: visible.project !== null && visible.project !== id };
}

function toPackFact(db: DatabaseSync, visible: Visibility, row: FactRow): PackFact {
  const project = factProject(db, visible, row.scope);
  return {
    kind: "fact", id: row.id, date: row.valid_from ?? row.recorded_at, scope: row.scope, ...(project ? { project } : {}), statement: row.statement,
    unconfirmed: row.status === "proposed", was: wasValue(db, visible, row), ...conflictMark(db, visible, row.id),
    entity: rootEntity(db, row.subject_entity_id),
  };
}

export interface PinnedFact {
  fact: PackFact;
  pinned: boolean;
  sensitivity: string;
  /** The relation and its value (the object's literal, or the name of the
   * object entity after merges): what the memory index shows (M9). */
  predicate: string;
  value: string;
}

/** Why a pinned fact a session's index showed is gone from its view:
 * - `superseded`: a newer fact replaced it;
 * - `withdrawn`: retracted, gone stale, orphaned, ended or deleted;
 * - `hidden`: still current, but no longer visible to this session (the
 *   owner changed what the bot's memory may read). Not a change in the
 *   fact, so the bot is never told it is outdated or false. */
export type GoneReason = "superseded" | "withdrawn" | "hidden";

export interface GoneFact { factId: number; reason: GoneReason }

/** The reason each of `ids` (facts the session was already shown, which its
 * filter no longer admits) left its view. Reads only each fact's status,
 * supersession and end of validity, never its text, scope or audience, so
 * nothing the session may not read reaches it: only a reason per id. */
export function goneReasons(db: DatabaseSync, ids: readonly number[], asOf: number): GoneFact[] {
  const read = db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?");
  return ids.map((factId) => {
    const row = read.get(factId) as { status: string; superseded_by: number | null; valid_to: number | null } | undefined;
    const ended = row !== undefined && row.valid_to !== null && row.valid_to <= asOf;
    if (row && (row.status === "superseded" || (ended && row.superseded_by !== null))) return { factId, reason: "superseded" };
    if (!row || ended || (row.status !== "active" && row.status !== "proposed")) return { factId, reason: "withdrawn" };
    return { factId, reason: "hidden" };
  });
}

/** The pinned core's candidates (K-11): active facts visible to the run in
 * the given scope patterns (a role's pinned scopes, inside its searchable
 * ones), best first: facts pinned by the owner, then health and safety,
 * then key facts (CORE_PREDICATES, M5), then confirmed, then newer, then by
 * id. Proposed facts never enter a
 * frozen prefix. Same visibility filter as retrieve(), inside the query. */
export function pinnedFacts(db: DatabaseSync, run: RetrievalRun, patterns: readonly string[]): PinnedFact[] {
  const searchable = visibilityOf(db, run);
  const visible = { ...searchable, scopes: searchable.scopes.filter((scope) => patterns.some((pattern) => matchesPattern(scope, pattern))) };
  if (visible.scopes.length === 0) return [];
  const rows = visibleQuery(db, visible, `
    SELECT f.id, f.subject_entity_id, f.object_entity_id, f.statement, f.scope, f.valid_from, f.recorded_at, f.status, f.pinned, f.trust,
      f.sensitivity, f.predicate, f.object_literal, 1 AS confirmed, NULL AS indexed
    FROM fact f WHERE f.status = 'active' AND ${visibleFact("f")}
    ORDER BY f.pinned DESC, (f.sensitivity = 'health') DESC, (f.predicate IN (SELECT value FROM json_each($core))) DESC, (f.trust = 'owner') DESC,
      coalesce(f.valid_from, f.recorded_at) DESC, f.id
    LIMIT ${PINNED_CANDIDATE_LIMIT}`, { core: JSON.stringify(CORE_PREDICATES) }).all() as unknown as (FactRow & { sensitivity: string; predicate: string; object_literal: string | null })[];
  return rows.map((row) => ({
    fact: toPackFact(db, visible, row), pinned: row.pinned === 1, sensitivity: row.sensitivity, predicate: row.predicate,
    value: row.object_literal ?? (row.object_entity_id === null ? "" : rootEntity(db, row.object_entity_id).name),
  }));
}

/** An owner's standing rule (0092) as the owner wrote it. */
export interface StandingRule {
  factId: number;
  /** The rule verbatim: its statement, which extraction cut from the
   * owner's own words. */
  text: string;
  /** When it started to hold: its valid_from, else when it was recorded. */
  since: number;
  /** The scope it is filed in: `project:<id>`, or `work_prefs:owner` for a
   * rule for all the owner's work. */
  scope: string;
  /** Whom it binds: the project's work, or all the owner's work. */
  about: "project" | "owner";
}

const OWNER_RULES = "work_prefs:owner";

/** Benchmark fix F2: the owner's standing rules active at run.asOf that bind
 * work on `projectId`, verbatim, oldest first by when each was said (a
 * numbered list keeps its order: its rules are recorded in one job, in the
 * answer's order): the project's own, and with `owner` the rules for all the
 * owner's work, whose subject is the owner. With no project, only the
 * owner's. A rule held for a project not registered yet is in no project's
 * list: registration moves it into the project's scope (held-rules.ts).
 * Superseded rules are history and never returned. Same visibility filter
 * as retrieve(), inside the query: a run that may not read a rule's scope
 * or audience does not get it. */
function standingRules(db: DatabaseSync, run: RetrievalRun, projectId: string | null, owner: boolean): StandingRule[] {
  const visible = visibilityOf(db, run);
  const rows = visibleQuery(db, visible, `
    SELECT f.id, f.statement, f.scope, coalesce(f.valid_from,
        (SELECT min(e.occurred_at) FROM fact_source s JOIN episode e ON e.id = s.episode_id WHERE s.fact_id = f.id), f.recorded_at) AS since
    FROM fact f JOIN entity subject ON subject.id = f.subject_entity_id
    WHERE f.status = 'active' AND f.predicate = $predicate AND ${visibleFact("f")}
      AND (f.scope = $project_scope OR ($owner = 1 AND f.scope = $owner_scope AND subject.kind = 'principal'))
    ORDER BY since, f.id`, { predicate: STANDING_RULE, project_scope: projectId === null ? null : `project:${projectId}`, owner_scope: OWNER_RULES, owner: owner ? 1 : 0 }).all() as
    { id: number; statement: string; scope: string; since: number }[];
  return rows.map(toStandingRule);
}

const toStandingRule = (row: { id: number; statement: string; scope: string; since: number }): StandingRule => ({
  factId: Number(row.id), text: row.statement, since: Number(row.since), scope: row.scope, about: row.scope === OWNER_RULES ? "owner" : "project",
});

/** A project's own standing rules (see standingRules). */
export function projectStandingRules(db: DatabaseSync, run: RetrievalRun, projectId: string): StandingRule[] {
  return standingRules(db, run, projectId, false);
}

/** Every standing rule that binds work on a project: the project's and the
 * owner's rules for all their work, oldest first, each labelled with its
 * scope and whom it binds. With no project (null), the owner's only. */
export function standingRulesFor(db: DatabaseSync, run: RetrievalRun, projectId: string | null): StandingRule[] {
  return standingRules(db, run, projectId, true);
}

/** The standing rules a run's brief carries (briefStandingRules). */
export interface BriefRules {
  /** The rules attached, oldest first. */
  rules: StandingRule[];
  /** Older rules left out for the cap, oldest first. */
  leftOut: StandingRule[];
  /** The receipt naming them, or null when there were none. */
  receiptId: number | null;
}

/** Benchmark fix F2c: the standing rules a routed run's brief carries, as
 * standingRulesFor() gives them under the run's own visibility. Rules are
 * never cut: when their text passes `maxChars` together, the newest are
 * kept, up to the cap, and the older ones are left out (named in the
 * receipt). The receipt (moment envelope, decisions.standingRules) names
 * the facts shown, so standingRulesShown() can read back what the run was
 * given. No rules: nothing is written. */
export function briefStandingRules(db: DatabaseSync, run: RetrievalRun, projectId: string | null, maxChars: number, options: { now?: () => number } = {}): BriefRules {
  const all = standingRulesFor(db, run, projectId);
  if (all.length === 0) return { rules: [], leftOut: [], receiptId: null };
  const kept = new Set<number>();
  let used = 0;
  // Newest first: a rule said later is kept before an older one.
  for (const rule of [...all].reverse()) {
    if (used + rule.text.length > maxChars) break;
    used += rule.text.length;
    kept.add(rule.factId);
  }
  const rules = all.filter((rule) => kept.has(rule.factId));
  const leftOut = all.filter((rule) => !kept.has(rule.factId));
  const receiptId = writeReceipt(db, (options.now ?? Date.now)(), run, "envelope", `standing rules for ${projectId ?? "all work"}`, {
    lists: { rules: all.map((rule) => rule.factId) },
    served: rules.map((rule) => factRef(rule.factId)),
    decisions: { standingRules: true, project: projectId, maxChars, leftOut: leftOut.map((rule) => factRef(rule.factId)) },
    tokens: estimateTokens(rules.map((rule) => rule.text).join("\n")),
  });
  return { rules, leftOut, receiptId };
}

/** The standing rules the run's brief was given (briefStandingRules), from
 * its latest standing-rules receipt, in the order shown: what a reviewer's
 * breaks quote is checked against (A1). Read under the run's audience and
 * scopes, but not its status or validity: a rule superseded since it was
 * shown is still what the run read. */
export function standingRulesShown(db: DatabaseSync, run: RetrievalRun): StandingRule[] {
  const receipt = db.prepare(`SELECT served_json FROM retrieval_receipt WHERE subject_kind = ? AND subject_id = ? AND moment = 'envelope'
    AND json_extract(decisions_json, '$.standingRules') = 1 ORDER BY id DESC LIMIT 1`).get(run.kind, run.id) as { served_json: string } | undefined;
  if (!receipt) return [];
  const ids = (JSON.parse(receipt.served_json) as string[]).map((ref) => Number(ref.slice("f:".length)));
  const visible = visibilityOf(db, run);
  const rows = visibleQuery(db, visible, `
    SELECT f.id, f.statement, f.scope, coalesce(f.valid_from, f.recorded_at) AS since
    FROM fact f WHERE f.id IN (SELECT value FROM json_each($ids)) AND f.predicate = $predicate AND ${factAudienceAndScope("f")}`,
  { ids: JSON.stringify(ids), predicate: STANDING_RULE }).all() as { id: number; statement: string; scope: string; since: number }[];
  const byId = new Map(rows.map((row) => [Number(row.id), toStandingRule(row)]));
  return ids.map((id) => byId.get(id)).filter((rule): rule is StandingRule => rule !== undefined);
}

/** Share of the query's content words a candidate covers: its indexed text
 * (statement, aliases, terms), plus the words of the names it was found by. */
function coverage(terms: readonly string[], text: string, names: readonly string[]): number {
  if (terms.length === 0) return names.length > 0 ? 1 : 0;
  const words = new Set([...tokenize(text), ...names.flatMap(tokenize)]);
  return terms.filter((term) => words.has(term)).length / terms.length;
}

interface Candidate { ref: string; kind: "fact" | "episode"; id: number; score: number }

const round = (value: number) => Math.round(value * 1e6) / 1e6;
const compareCandidates = (a: Candidate, b: Candidate) =>
  b.score - a.score || (a.kind === b.kind ? 0 : a.kind === "fact" ? -1 : 1) || a.id - b.id;

/** R3: the index to cut at (exclusive), at the largest relative gap between
 * consecutive scores when it is wider than CUT_MIN_GAP. */
function adaptiveCut(scores: readonly number[]): { at: number; gap: number } | null {
  let best: { at: number; gap: number } | null = null;
  for (let index = 0; index + 1 < scores.length; index += 1) {
    const gap = scores[index]! > 0 ? (scores[index]! - scores[index + 1]!) / scores[index]! : 0;
    if (gap > CUT_MIN_GAP && (!best || gap > best.gap)) best = { at: index + 1, gap: round(gap) };
  }
  return best;
}

function writeReceipt(db: DatabaseSync, at: number, run: RetrievalRun, moment: RetrievalMoment, query: string, receipt: {
  lists: Record<string, unknown>; served: readonly string[]; decisions: Record<string, unknown>; tokens: number;
}): number {
  return inTransaction(db, () => Number(db.prepare(`
    INSERT INTO retrieval_receipt (at, subject_kind, subject_id, moment, query_hash, lists_json, served_json, decisions_json, tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    at, run.kind, run.id, moment, createHash("sha256").update(query).digest("hex"),
    JSON.stringify(receipt.lists), JSON.stringify(receipt.served), JSON.stringify(receipt.decisions), receipt.tokens,
  ).lastInsertRowid));
}

function checkBudget(budget: RetrievalBudget): void {
  if (!Number.isInteger(budget.maxFacts) || budget.maxFacts < 1 || !Number.isInteger(budget.maxTokens) || budget.maxTokens < 1) {
    throw new RetrievalError("A retrieval budget allows at least one fact and one token.");
  }
}

const MOMENTS: readonly RetrievalMoment[] = ["pin", "envelope", "tool"];

/** The one read path (3.3). Same inputs and store data give the same bytes
 * (K-8); every decision lands in the receipt (K-10). */
export function retrieve(db: DatabaseSync, run: RetrievalRun, query: string, moment: RetrievalMoment, budget: RetrievalBudget, options: RetrieveOptions = {}): KnowledgeSlice {
  if (!MOMENTS.includes(moment)) throw new RetrievalError(`Unknown retrieval moment ${JSON.stringify(moment)}.`);
  checkBudget(budget);
  const hops = options.hops ?? 2;
  const now = options.now ?? Date.now;
  const visible = visibilityOf(db, run);
  const terms = queryTerms(query);

  const named = namedEntities(db, visible, query);
  const seeds = [...new Set(named.map((hit) => hit.id))];
  const fts = ftsList(db, visible, terms);
  const { entity, walk } = entityLists(db, visible, seeds, hops);
  const legacy = legacyList(db, visible, terms);
  const vector = options.vector ? vectorList(visible, options.vector) : [];
  const asked = [...new Set(options.include ?? [])].filter((id) => Number.isSafeInteger(id) && id > 0);
  const briefRows = factRows(db, visible, asked);
  const brief = asked.filter((id) => briefRows.has(id));
  const candidates = { fts: fts.map((r) => r.id), entity: entity.map((r) => r.id), walk: walk.map((r) => r.id), legacy: legacy.map((r) => r.id), brief, vector: vector.map((r) => r.id) };

  const factIds = [...new Set([...candidates.fts, ...candidates.entity, ...candidates.walk, ...candidates.vector])];
  const facts = factRows(db, visible, factIds);
  const episodes = episodeRows(db, visible, candidates.legacy);

  const fused = new Map<string, Candidate>();
  const add = (kind: Candidate["kind"], list: readonly Ranked[]) => list.forEach((hit, index) => {
    const ref = kind === "fact" ? factRef(hit.id) : episodeRef(hit.id);
    const entry = fused.get(ref) ?? { ref, kind, id: hit.id, score: 0 };
    entry.score += 1 / (RRF_K + index + 1);
    fused.set(ref, entry);
  });
  add("fact", fts);
  add("fact", entity);
  add("fact", walk);
  add("fact", vector);
  add("episode", legacy);
  for (const entry of fused.values()) {
    const row = entry.kind === "fact" ? facts.get(entry.id) : undefined;
    if (row?.confirmed) entry.score *= CONFIRMED_BOOST;
    if (row?.pinned) entry.score *= PINNED_BOOST;
  }
  const briefSet = new Set(brief);
  const ranked = [...fused.values()]
    .filter((entry) => (entry.kind === "fact" ? facts.has(entry.id) && !briefSet.has(entry.id) : episodes.has(entry.id))).sort(compareCandidates);

  const seedNames = new Map<number, string[]>();
  if (seeds.length > 0) {
    for (const hit of entity) {
      const row = facts.get(hit.id)!;
      const grams = named.filter((name) => name.id === row.subject_entity_id || name.id === row.object_entity_id).map((name) => name.gram);
      seedNames.set(hit.id, grams.length > 0 ? grams : named.map((name) => name.gram));
    }
  }
  const near = new Map(vector.filter((hit) => hit.similarity >= VECTOR_EVIDENCE_MIN).map((hit) => [hit.id, hit.similarity]));
  const evidence = (entry: Candidate) => entry.kind === "fact"
    ? Math.max(coverage(terms, facts.get(entry.id)!.indexed ?? facts.get(entry.id)!.statement, seedNames.get(entry.id) ?? []), near.get(entry.id) ?? 0)
    : coverage(terms, episodes.get(entry.id)!.text, []);
  const best = ranked.reduce((max, entry) => Math.max(max, evidence(entry)), 0);

  const lists = {
    fts: fts.map((r) => [r.id, round(r.score)]), entity: entity.map((r) => [r.id, r.score]), walk: walk.map((r) => [r.id, r.score]),
    legacy: legacy.map((r) => [r.id, round(r.score)]), fused: ranked.map((entry) => [entry.ref, round(entry.score)]),
    ...(options.include ? { brief } : {}),
    ...(options.vector ? { vector: vector.map((r) => [r.id, round(r.similarity)]) } : {}),
  };
  const decisions: Record<string, unknown> = {
    gate: terms.length === 0 && seeds.length === 0 && vector.length === 0 ? "no_terms" : "searched",
    speed: "fast", hops, scopes: visible.patterns, audience: visible.audience, budget, bestEvidence: round(best),
    ...(options.include ? { briefDropped: asked.length - brief.length + (options.unresolved ?? 0) } : {}),
    ...(options.vector ? { vectors: { index: options.vector.index.kind, model: options.vector.modelId } } : {}),
  };
  const weak = ranked.length === 0 || best < ABSTAIN_BELOW;

  if (weak && brief.length === 0) {
    const line = abstainLine(visible.patterns);
    const tokens = estimateTokens(line);
    const receiptId = writeReceipt(db, now(), run, moment, query, { lists, served: [], decisions: { ...decisions, abstain: true, cut: null, overflow: [] }, tokens });
    return { text: line, lines: [line], served: [], overflow: [], abstained: true, tokens, receiptId, candidates, repeated: [] };
  }

  // A weak search keeps only what the brief named.
  const cut = weak ? null : adaptiveCut(ranked.map((entry) => entry.score));
  const relevant = [...brief.map((id) => ({ kind: "fact" as const, id })), ...(weak ? [] : cut ? ranked.slice(0, cut.at) : ranked)];
  const already = options.served ?? new Set<number>();
  const repeated = relevant.filter((entry) => entry.kind === "fact" && already.has(entry.id)).map((entry) => entry.id);
  const kept = relevant.filter((entry) => !(entry.kind === "fact" && already.has(entry.id)));
  const items: PackItem[] = kept.map((entry) => {
    if (entry.kind === "fact" && briefSet.has(entry.id)) return toPackFact(db, visible, briefRows.get(entry.id)!);
    if (entry.kind === "fact") return toPackFact(db, visible, facts.get(entry.id)!);
    const row = episodes.get(entry.id)!;
    return { kind: "episode", id: row.id, date: row.occurred_at, text: row.text } satisfies PackEpisode;
  });
  const packed = packItems(items, budget);
  const served = packed.served.map(itemRef);
  const overflow = packed.overflow.map(itemRef);
  const receiptId = writeReceipt(db, now(), run, moment, query, {
    lists, served,
    decisions: { ...decisions, abstain: false, weak, cut: cut ? { ...cut, dropped: ranked.slice(cut.at).map((entry) => entry.ref) } : null, overflow,
      ...(options.served ? { repeated: repeated.map(factRef) } : {}) },
    tokens: packed.tokens,
  });
  return { text: packed.lines.join("\n"), lines: packed.lines, served, overflow, abstained: false, tokens: packed.tokens, receiptId, candidates, repeated };
}

export interface KnowledgeGetResult {
  found: boolean;
  text: string;
  lines: string[];
  served: string[];
  overflow: string[];
  tokens: number;
  receiptId: number;
}

const REF = /^(f|ent|ep):([1-9]\d*)$/;

/** knowledge_get (3.0.3 R1, tier 4; the tool is K-13): a fact with its
 * sources and quoted spans, an entity's facts, or an episode, under the same
 * visibility as retrieve(). Anything the run may not see reads "not found",
 * exactly like an id that does not exist, so nothing leaks its existence. */
export function knowledgeGet(db: DatabaseSync, run: RetrievalRun, ref: string, budget: RetrievalBudget, options: { now?: () => number } = {}): KnowledgeGetResult {
  checkBudget(budget);
  const now = options.now ?? Date.now;
  const visible = visibilityOf(db, run);
  const match = REF.exec(ref.trim());
  const notFound = (): KnowledgeGetResult => {
    const line = `not found: ${match ? ref.trim() : "an id looks like f:12, ent:3 or ep:5"}`;
    const tokens = estimateTokens(line);
    const receiptId = writeReceipt(db, now(), run, "tool", `get:${ref}`, { lists: {}, served: [], decisions: { get: true, found: false, scopes: visible.patterns, audience: visible.audience }, tokens });
    return { found: false, text: line, lines: [line], served: [], overflow: [], tokens, receiptId };
  };
  if (!match) return notFound();
  const [, kind, digits] = match;
  const id = Number(digits);
  let lines: string[] = [];
  let served: string[] = [];
  let overflow: string[] = [];
  let listed: number[] = [];

  if (kind === "f") {
    const row = factRows(db, visible, [id]).get(id);
    if (!row) return notFound();
    const sources = visibleQuery(db, visible, `
      SELECT s.episode_id AS episode_id, s.quoted_span AS span, e.occurred_at AS at FROM fact_source s JOIN episode e ON e.id = s.episode_id
      WHERE s.fact_id = $fact AND ${visibleEpisode("e")} ORDER BY e.occurred_at, s.episode_id, s.span_start`, { fact: id }).all() as { episode_id: number; span: string; at: number }[];
    lines = [renderFact(toPackFact(db, visible, row)), ...sources.map((source) => `  source ${episodeRef(source.episode_id)} ${new Date(source.at).toISOString().slice(0, 10)}: "${source.span.replace(/\s+/g, " ").trim()}"`)];
    served = [factRef(id)];
    listed = [id];
  } else if (kind === "ep") {
    const row = episodeRows(db, visible, [id]).get(id);
    if (!row) return notFound();
    lines = [renderEpisode({ kind: "episode", id: row.id, date: row.occurred_at, text: row.text })];
    served = [episodeRef(id)];
  } else {
    const { entity } = entityLists(db, visible, [id], 1);
    if (entity.length === 0) return notFound();
    const rows = factRows(db, visible, entity.map((hit) => hit.id));
    const ordered = [...rows.values()].sort((a, b) => b.pinned - a.pinned || a.id - b.id);
    const packed = packItems(ordered.map((row) => toPackFact(db, visible, row)), budget);
    // M9: the entities this one's facts link it to, so a reader can go on
    // from the memory index's topic to the next (each a visible fact's end).
    const self = rootEntity(db, id).id;
    const linked = new Map<number, string>();
    for (const row of ordered) {
      for (const end of [row.subject_entity_id, row.object_entity_id]) {
        if (end === null) continue;
        const root = rootEntity(db, end);
        if (root.id !== self) linked.set(root.id, root.name);
      }
    }
    lines = linked.size > 0 ? [...packed.lines, `links: ${[...linked].sort(([a], [b]) => a - b).map(([entity, name]) => `${name} ${entityRef(entity)}`).join(", ")}`] : packed.lines;
    served = packed.served.map(itemRef);
    overflow = packed.overflow.map(itemRef);
    listed = ordered.map((row) => row.id);
  }
  const text = lines.join("\n");
  const tokens = estimateTokens(text);
  const receiptId = writeReceipt(db, now(), run, "tool", `get:${ref}`, {
    lists: { get: listed }, served, decisions: { get: true, found: true, scopes: visible.patterns, audience: visible.audience, overflow }, tokens,
  });
  return { found: true, text, lines, served, overflow, tokens, receiptId };
}
