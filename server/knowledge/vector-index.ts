// K-16: the vector index of the optional vector search add-on
// (rnd/knowledge-slices.md K-16, rnd/finish-plan.md section 1.6, owner
// decisions of 2026-12-16). Two implementations behind one interface:
//
// - brute force: a scan over fact_embedding (migration 0055), the source of
//   truth for vectors. Needs no extension, so it always works, and a
//   VACUUM INTO copy of hattera.db keeps working vectors.
// - vec0: sqlite-vec's KNN table, loaded ONLY from the component the owner
//   downloaded (the sqlite-vec component folder, `<kind>/<version>/<platform>-<arch>`
//   under components, after its `ready` marker). Never from node_modules, never from the app bundle:
//   sqlite-vec is not a dependency of Hattera. Once loaded, extension loading
//   is switched off again on the connection.
// If the library is missing or fails to load, the index is brute force with
// a notice the owner sees, and search still answers.
//
// The vec0 table lives in its own file (vectors.db, attached as `vec`), not
// in hattera.db: node:sqlite runs SQLite in defensive mode, so a vec0 table
// left in hattera.db after its library went missing could never be dropped
// (DROP needs the module, and writable_schema is refused). As a side file it
// is a mirror of fact_embedding: rebuilt when the index opens, deleted when
// the add-on turns off.
//
// SP-6's findings shape the vec0 SQL: L2 distance (vectors are unit length,
// so it ranks like cosine); a partition key `IN (...)` returns k rows per
// partition, so KNN over several scopes is merged and cut in a MATERIALIZED
// CTE, over-fetched so the audience join cannot starve the result; no upsert
// (INSERT OR REPLACE is refused), so an upsert is a delete then an insert;
// ids are bound as BigInt (a JS number binds as REAL, which vec0 refuses).
//
// Every KNN runs under the caller's visibility fragment (retrieve.ts), so a
// fact the run's audience may not see is never ranked.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { componentFolder, componentReady, type DownloadTarget } from "./components/download.ts";
import { entriesFor, type ComponentSpec } from "./components/manifest.ts";

/** Vectors are cut to this many dimensions and normalised again (SP-7). */
export const VECTOR_DIMS = 256;
/** The side file holding the vec0 table. */
export const VECTORS_FILE = "vectors.db";
/** vec0 rows fetched per partition for each row asked for, so the audience
 * join after the KNN cannot starve the result. */
export const VEC0_OVERFETCH = 4;

/** A visibility fragment over the fact table aliased `f`, with the named
 * parameters it reads (retrieve.ts visibleFact). */
export interface VisibleFacts {
  sql: string;
  params: Record<string, SQLInputValue>;
  /** The scopes the fragment admits: vec0's partition keys. */
  scopes: readonly string[];
}

export interface VectorHit { id: number; distance: number }

export interface FactVector { factId: number; scope: string; vector: Float32Array }

export interface VectorIndex {
  readonly kind: "vec0" | "brute-force";
  /** Why the index is not vec0, for the owner; null when it is. */
  readonly notice: string | null;
  /** Writes (or replaces) the facts' vectors, made with `modelId`. */
  upsert(rows: readonly FactVector[], modelId: string, at: number): void;
  remove(factIds: readonly number[]): void;
  /** The `k` nearest visible facts with a vector of `modelId`, nearest first
   * (L2 distance, then id). */
  knn(vector: Float32Array, k: number, modelId: string, visible: VisibleFacts): VectorHit[];
  /** Turning off: every vector goes, and the vec0 table and file with them. */
  clear(): void;
}

export class VectorIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VectorIndexError";
  }
}

/** A unit-length vector of VECTOR_DIMS finite numbers, or an error. */
export function checkVector(vector: Float32Array): Float32Array {
  if (!(vector instanceof Float32Array) || vector.length !== VECTOR_DIMS) throw new VectorIndexError(`A vector has ${VECTOR_DIMS} dimensions.`);
  let norm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new VectorIndexError("A vector holds only finite numbers.");
    norm += value * value;
  }
  if (Math.abs(Math.sqrt(norm) - 1) > 1e-3) throw new VectorIndexError("A vector is normalised to unit length.");
  return vector;
}

/** Cuts a model's vector to VECTOR_DIMS and normalises it again (SP-7). */
export function truncateAndNormalise(values: ArrayLike<number>): Float32Array {
  if (values.length < VECTOR_DIMS) throw new VectorIndexError(`The model gave ${values.length} dimensions; at least ${VECTOR_DIMS} are needed.`);
  const out = new Float32Array(VECTOR_DIMS);
  let norm = 0;
  for (let index = 0; index < VECTOR_DIMS; index += 1) {
    out[index] = values[index]!;
    norm += out[index]! * out[index]!;
  }
  const length = Math.sqrt(norm);
  if (!(length > 0) || !Number.isFinite(length)) throw new VectorIndexError("The model gave a zero or broken vector.");
  for (let index = 0; index < VECTOR_DIMS; index += 1) out[index]! /= length;
  return out;
}

/** The bytes SQLite stores and sqlite-vec reads: little-endian float32. */
export const vectorBytes = (vector: Float32Array): Uint8Array => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);

export function vectorFromBytes(bytes: Uint8Array): Float32Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function l2(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) {
    const d = a[index]! - b[index]!;
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/** Cosine similarity of two unit vectors, from their L2 distance. */
export const similarity = (distance: number): number => 1 - (distance * distance) / 2;

/** Only the named parameters a statement uses: node:sqlite refuses others. */
function bound(sql: string, params: Record<string, SQLInputValue>): Record<string, SQLInputValue> {
  return Object.fromEntries(Object.entries(params).filter(([name]) => new RegExp(`\\$${name}\\b`).test(sql)));
}

const compareHits = (a: VectorHit, b: VectorHit) => a.distance - b.distance || a.id - b.id;

/** The writes and reads every implementation shares: fact_embedding. */
function embeddingRows(db: DatabaseSync) {
  const upsert = db.prepare(`INSERT INTO fact_embedding (fact_id, model_id, dims, vector, embedded_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (fact_id) DO UPDATE SET model_id = excluded.model_id, dims = excluded.dims, vector = excluded.vector, embedded_at = excluded.embedded_at`);
  return {
    upsert(rows: readonly FactVector[], modelId: string, at: number) {
      for (const row of rows) upsert.run(row.factId, modelId, VECTOR_DIMS, vectorBytes(checkVector(row.vector)), at);
    },
    remove(factIds: readonly number[]) {
      if (factIds.length) db.prepare("DELETE FROM fact_embedding WHERE fact_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(factIds));
    },
    clear() {
      db.exec("DELETE FROM fact_embedding");
    },
  };
}

/** Removes vectors.db and its journal files. */
function removeVectorsFile(file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${file}${suffix}`, { force: true });
}

/** The brute-force index: a scan over the visible facts' vectors. With
 * `vectorsFile`, turning off also removes a vec0 side file an earlier run
 * left (its library since gone). */
export function bruteForceIndex(db: DatabaseSync, options: { notice?: string | null; vectorsFile?: string } = {}): VectorIndex {
  const notice = options.notice ?? null;
  const rows = embeddingRows(db);
  return {
    kind: "brute-force",
    notice,
    upsert: (list, modelId, at) => rows.upsert(list, modelId, at),
    remove: (ids) => rows.remove(ids),
    knn(vector, k, modelId, visible) {
      checkVector(vector);
      if (!(k > 0) || visible.scopes.length === 0) return [];
      const sql = `SELECT fe.fact_id AS id, fe.vector AS vector FROM fact_embedding fe JOIN fact f ON f.id = fe.fact_id
        WHERE fe.model_id = $vec_model AND fe.dims = ${VECTOR_DIMS} AND ${visible.sql}`;
      const found = db.prepare(sql).all(bound(sql, { ...visible.params, vec_model: modelId })) as { id: number; vector: Uint8Array }[];
      return found.map((row) => ({ id: Number(row.id), distance: l2(vector, vectorFromBytes(row.vector)) })).sort(compareHits).slice(0, k);
    },
    clear() {
      rows.clear();
      if (options.vectorsFile) removeVectorsFile(options.vectorsFile);
    },
  };
}

// ── vec0 ──

/** The statements the vec0 index issues. Exported so their shape is tested
 * as strings: the real library is not installed in CI. */
export const VEC0_SQL = {
  attach: "ATTACH DATABASE $vec_file AS vec",
  detach: "DETACH DATABASE vec",
  create: `CREATE VIRTUAL TABLE IF NOT EXISTS vec.fact_vec USING vec0(fact_id integer primary key, scope_key text partition key, embedding float[${VECTOR_DIMS}])`,
  drop: "DROP TABLE IF EXISTS vec.fact_vec",
  /** Upsert is this delete, then insert: vec0 refuses INSERT OR REPLACE. */
  delete: "DELETE FROM vec.fact_vec WHERE fact_id = ?",
  insert: "INSERT INTO vec.fact_vec (fact_id, scope_key, embedding) VALUES (?, ?, ?)",
  /** Vectors in vec0 with no current row in fact_embedding (a fact deleted
   * for privacy, or another model's). */
  stale: "SELECT v.fact_id AS id FROM vec.fact_vec v WHERE NOT EXISTS (SELECT 1 FROM fact_embedding fe WHERE fe.fact_id = v.fact_id AND fe.model_id = $vec_model)",
  /** fact_embedding rows vec0 does not hold yet. */
  missing: `SELECT fe.fact_id AS id, f.scope AS scope, fe.vector AS vector FROM fact_embedding fe JOIN fact f ON f.id = fe.fact_id
    WHERE fe.model_id = $vec_model AND fe.dims = ${VECTOR_DIMS} AND NOT EXISTS (SELECT 1 FROM vec.fact_vec v WHERE v.fact_id = fe.fact_id)`,
  /** KNN over several scopes: k per partition from vec0, then merged and cut
   * after the visibility join (SP-6). An outer LIMIT on the vec0 query itself
   * is refused, hence the CTE. */
  knn: (visibleSql: string) => `WITH c AS MATERIALIZED (
      SELECT fact_id, distance FROM vec.fact_vec
      WHERE embedding MATCH $vec_query AND k = $vec_fetch AND scope_key IN (SELECT value FROM json_each($vec_scopes))
    )
    SELECT c.fact_id AS id, c.distance AS distance FROM c
      JOIN fact_embedding fe ON fe.fact_id = c.fact_id AND fe.model_id = $vec_model
      JOIN fact f ON f.id = c.fact_id
    WHERE ${visibleSql}
    ORDER BY c.distance, c.fact_id LIMIT $vec_limit`,
} as const;

/** What vec0 runs its SQL through: the connection, or a recorder in tests. */
export interface SqlRunner {
  exec(sql: string): void;
  run(sql: string, params?: SQLInputValue[] | Record<string, SQLInputValue>): void;
  all(sql: string, params?: SQLInputValue[] | Record<string, SQLInputValue>): Record<string, SQLInputValue>[];
}

export function connectionRunner(db: DatabaseSync): SqlRunner {
  const call = (sql: string, params: SQLInputValue[] | Record<string, SQLInputValue> | undefined, method: "run" | "all") => {
    const statement = db.prepare(sql);
    if (params === undefined) return statement[method]();
    return Array.isArray(params) ? statement[method](...params) : statement[method](bound(sql, params));
  };
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => { call(sql, params, "run"); },
    all: (sql, params) => call(sql, params, "all") as Record<string, SQLInputValue>[],
  };
}

/** The vec0 index over an attached vectors.db. The library is already
 * loaded on the connection (openVectorIndex). */
export function vec0Index(db: DatabaseSync, sql: SqlRunner, options: { vectorsFile: string; modelId: string }): VectorIndex {
  const rows = embeddingRows(db);
  const insert = (row: { factId: number; scope: string; vector: Float32Array }) => {
    sql.run(VEC0_SQL.delete, [BigInt(row.factId)]);
    sql.run(VEC0_SQL.insert, [BigInt(row.factId), row.scope, vectorBytes(row.vector)]);
  };
  sql.run(VEC0_SQL.attach, { vec_file: options.vectorsFile });
  sql.exec(VEC0_SQL.create);
  // Mirror fact_embedding: drop what it no longer holds, add what is new.
  for (const row of sql.all(VEC0_SQL.stale, { vec_model: options.modelId })) sql.run(VEC0_SQL.delete, [BigInt(Number(row.id))]);
  for (const row of sql.all(VEC0_SQL.missing, { vec_model: options.modelId })) {
    insert({ factId: Number(row.id), scope: String(row.scope), vector: vectorFromBytes(row.vector as Uint8Array) });
  }
  return {
    kind: "vec0",
    notice: null,
    upsert(list, modelId, at) {
      rows.upsert(list, modelId, at);
      for (const row of list) insert(row);
    },
    remove(ids) {
      rows.remove(ids);
      for (const id of ids) sql.run(VEC0_SQL.delete, [BigInt(id)]);
    },
    knn(vector, k, modelId, visible) {
      checkVector(vector);
      if (!(k > 0) || visible.scopes.length === 0) return [];
      const text = VEC0_SQL.knn(visible.sql);
      const found = sql.all(text, {
        ...visible.params, vec_query: vectorBytes(vector), vec_fetch: k * VEC0_OVERFETCH, vec_scopes: JSON.stringify(visible.scopes), vec_model: modelId, vec_limit: k,
      });
      return found.map((row) => ({ id: Number(row.id), distance: Number(row.distance) }));
    },
    clear() {
      rows.clear();
      sql.exec(VEC0_SQL.drop);
      sql.exec(VEC0_SQL.detach);
      removeVectorsFile(options.vectorsFile);
    },
  };
}

/** Loads a native SQLite extension. The seam tests replace. */
export type LoadExtension = (db: DatabaseSync, path: string) => void;
const loadFromFile: LoadExtension = (db, path) => db.loadExtension(path);

/** The vec0 loadable inside the downloaded sqlite-vec component, or null
 * when the component is not in place (no `ready` marker) or has no build
 * for this platform. The file name comes from the manifest only. */
export function vec0Path(target: DownloadTarget, spec: ComponentSpec): string | null {
  if (spec.kind !== "sqlite-vec" || !componentReady(target, spec)) return null;
  const entries = entriesFor(spec, target.platform, target.arch);
  const files = (entries ?? []).flatMap((entry) => (entry.type === "file" ? [entry.path] : entry.extract.map((file) => file.to)));
  const loadable = files.find((file) => /\.(?:dylib|so|dll)$/u.test(file));
  if (!loadable) return null;
  const path = join(componentFolder(target, spec), loadable);
  return existsSync(path) ? path : null;
}

export const NOTICES = {
  missing: "The sqlite-vec component is not installed, so vector search uses the slower built-in scan.",
  failed: (reason: string) => `sqlite-vec could not be loaded (${reason}), so vector search uses the slower built-in scan.`,
} as const;

export interface OpenVectorIndexOptions {
  /** Where the downloaded components are. */
  components: DownloadTarget;
  /** The sqlite-vec component of the manifest in force. */
  spec: ComponentSpec;
  /** The model the add-on's vectors are made with. */
  modelId: string;
  /** Folder of hattera.db, where vectors.db goes. */
  dataDir: string;
  load?: LoadExtension;
  /** The vec0 SQL runner; the connection by default. */
  runner?: (db: DatabaseSync) => SqlRunner;
}

/** vec0 when the downloaded library loads, else brute force with the
 * reason. Extension loading is on only for the one load call. */
export function openVectorIndex(db: DatabaseSync, options: OpenVectorIndexOptions): VectorIndex {
  const vectorsFile = join(options.dataDir, VECTORS_FILE);
  const fallback = (notice: string) => bruteForceIndex(db, { notice, vectorsFile });
  const path = vec0Path(options.components, options.spec);
  if (!path) return fallback(NOTICES.missing);
  const load = options.load ?? loadFromFile;
  try {
    db.enableLoadExtension(true);
    try {
      load(db, path);
    } finally {
      db.enableLoadExtension(false);
    }
  } catch (error) {
    return fallback(NOTICES.failed(error instanceof Error ? error.message : String(error)));
  }
  try {
    return vec0Index(db, (options.runner ?? connectionRunner)(db), { vectorsFile, modelId: options.modelId });
  } catch (error) {
    // vectors.db may be attached already; brute force never reads it.
    if ((db.prepare("SELECT 1 FROM pragma_database_list WHERE name = 'vec'").get())) db.exec(VEC0_SQL.detach);
    return fallback(NOTICES.failed(error instanceof Error ? error.message : String(error)));
  }
}
