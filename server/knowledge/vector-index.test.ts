// K-16: the vector index. Brute force runs for real on a temporary
// hattera.db. The vec0 implementation is tested without the library (it is
// never installed in CI, and Hattera never ships it): its load goes through
// a fake loader seam, its SQL through a recording runner, and the shape of
// that SQL is pinned as strings. What needs the real loadable (vec0 against
// brute-force parity, the IN partition trap, BigInt and upsert against the
// real table) waits for the owner to pin the manifest (D1).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { READY_MARKER } from "./components/download.ts";
import type { ComponentSpec } from "./components/manifest.ts";
import { createKnowledgeStore } from "./store.ts";
import {
  bruteForceIndex, checkVector, l2, NOTICES, openVectorIndex, truncateAndNormalise, VEC0_OVERFETCH, VEC0_SQL, vec0Index, vec0Path, VECTOR_DIMS,
  VECTORS_FILE, VectorIndexError, type SqlRunner, type VisibleFacts,
} from "./vector-index.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const NOW = Date.UTC(2026, 11, 17);
const MODEL = "fixture-model@1";

function open(options: { allowExtension?: boolean; dataDir?: string } = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "omb-vector-"));
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", now: () => new Date(1_000), ...(options.allowExtension ? { allowExtension: true } : {}) });
  opened.push(hdb);
  return { hdb, dataDir, store: createKnowledgeStore(hdb.db, { now: () => NOW }) };
}

/** A seeded generator, so a failure replays. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function unitVector(next: () => number): Float32Array {
  return truncateAndNormalise(Array.from({ length: VECTOR_DIMS }, () => next() * 2 - 1));
}

/** Facts in two scopes, each with a random unit vector. */
function seed(store: ReturnType<typeof createKnowledgeStore>, count: number, next: () => number) {
  const scopes = ["personal:owner", "project:x"];
  const entities = scopes.map((scope) => store.addEntity({ kind: "topic", name: `Topic ${scope}`, scope }, "system:test"));
  return Array.from({ length: count }, (_, index) => {
    const scope = scopes[index % 2]!;
    const factId = store.addFact({
      subjectEntityId: entities[index % 2]!, predicate: "related_to", object: { literal: `v${index}` }, statement: `Fact number ${index}.`,
      scope, audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
    }, [], "owner");
    return { factId, scope, vector: unitVector(next) };
  });
}

/** A visibility fragment like retrieve.ts's, by scope only. */
const visibleIn = (scopes: string[]): VisibleFacts => ({
  sql: "f.status = 'active' AND f.scope IN (SELECT value FROM json_each($vis_scopes))",
  params: { vis_scopes: JSON.stringify(scopes), vis_unused: 1 },
  scopes,
});

/** The exact answer, in JS, for comparison. */
function exactTop(rows: { factId: number; scope: string; vector: Float32Array }[], query: Float32Array, k: number, scopes: string[]) {
  return rows.filter((row) => scopes.includes(row.scope)).map((row) => ({ id: row.factId, distance: l2(query, row.vector) }))
    .sort((a, b) => a.distance - b.distance || a.id - b.id).slice(0, k).map((hit) => hit.id);
}

describe("migration 0055", () => {
  it("adds fact_embedding and embedding_state, with the add-on off", () => {
    const { hdb } = open();
    expect(hdb.db.prepare("SELECT enabled, model_id FROM embedding_state").all()).toEqual([{ enabled: 0, model_id: null }]);
    expect(() => hdb.db.prepare("INSERT INTO embedding_state (id, enabled) VALUES (2, 0)").run()).toThrow();
    expect(() => hdb.db.prepare("UPDATE embedding_state SET enabled = 1").run()).toThrow(/CHECK/);
    // A vector's bytes match its dimensions.
    const { store } = { store: createKnowledgeStore(hdb.db, { now: () => NOW }) };
    const [row] = seed(store, 1, random(1));
    expect(() => hdb.db.prepare("INSERT INTO fact_embedding (fact_id, model_id, dims, vector, embedded_at) VALUES (?, ?, 256, ?, 0)")
      .run(row!.factId, MODEL, new Uint8Array(12))).toThrow(/CHECK/);
    // fact_vec is never made by a migration.
    expect(hdb.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'fact_vec%'").all()).toEqual([]);
  });
});

describe("vectors", () => {
  it("are cut to 256 dimensions and normalised again", () => {
    const long = Array.from({ length: 768 }, (_, index) => (index < VECTOR_DIMS ? 2 : 100));
    const vector = truncateAndNormalise(long);
    expect(vector).toHaveLength(VECTOR_DIMS);
    expect(vector[0]).toBeCloseTo(1 / 16, 6);
    expect(() => checkVector(vector)).not.toThrow();
    expect(() => truncateAndNormalise(Array.from({ length: VECTOR_DIMS }, () => 0))).toThrow(VectorIndexError);
    expect(() => checkVector(new Float32Array(VECTOR_DIMS))).toThrow(/unit length/);
    expect(() => checkVector(new Float32Array(3))).toThrow(/256 dimensions/);
  });
});

describe("brute-force index", () => {
  it("answers KNN over two scopes with the exact global top k", () => {
    const { hdb, store } = open();
    const next = random(42);
    const rows = seed(store, 400, next);
    const index = bruteForceIndex(hdb.db);
    index.upsert(rows, MODEL, NOW);
    expect(index.kind).toBe("brute-force");
    for (let query = 0; query < 20; query += 1) {
      const vector = unitVector(next);
      const both = ["personal:owner", "project:x"];
      expect(index.knn(vector, 10, MODEL, visibleIn(both)).map((hit) => hit.id)).toEqual(exactTop(rows, vector, 10, both));
      expect(index.knn(vector, 10, MODEL, visibleIn(["project:x"])).map((hit) => hit.id)).toEqual(exactTop(rows, vector, 10, ["project:x"]));
    }
  });

  it("never ranks a fact the visibility fragment hides, nor another model's vector", () => {
    const { hdb, store } = open();
    const rows = seed(store, 6, random(7));
    const index = bruteForceIndex(hdb.db);
    index.upsert(rows.slice(0, 4), MODEL, NOW);
    index.upsert(rows.slice(4), "other-model", NOW);
    store.setStatus(rows[0]!.factId, "retracted", "owner");
    const hits = index.knn(rows[0]!.vector, 10, MODEL, visibleIn(["personal:owner", "project:x"])).map((hit) => hit.id);
    expect(hits.sort()).toEqual([rows[1]!.factId, rows[2]!.factId, rows[3]!.factId].sort());
    expect(index.knn(rows[1]!.vector, 10, MODEL, visibleIn([]))).toEqual([]);
  });

  it("replaces a fact's vector on upsert and forgets it on remove and clear", () => {
    const { hdb, store } = open();
    const next = random(9);
    const [row] = seed(store, 1, next);
    const index = bruteForceIndex(hdb.db);
    index.upsert([row!], MODEL, NOW);
    const replacement = unitVector(next);
    index.upsert([{ ...row!, vector: replacement }], MODEL, NOW + 1);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact_embedding").get()).toEqual({ n: 1 });
    expect(index.knn(replacement, 1, MODEL, visibleIn(["personal:owner"]))[0]!.distance).toBeCloseTo(0, 5);
    index.remove([row!.factId]);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact_embedding").get()).toEqual({ n: 0 });
    index.upsert([row!], MODEL, NOW);
    index.clear();
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact_embedding").get()).toEqual({ n: 0 });
  });

  it("keeps working vectors in a VACUUM INTO copy", () => {
    const { hdb, store } = open();
    const next = random(11);
    const rows = seed(store, 50, next);
    bruteForceIndex(hdb.db).upsert(rows, MODEL, NOW);
    const copyDir = mkdtempSync(join(tmpdir(), "omb-vector-copy-"));
    hdb.db.exec(`VACUUM INTO '${join(copyDir, "hattera.db").replaceAll("'", "''")}'`);
    const copy = open({ dataDir: copyDir }).hdb;
    const query = unitVector(next);
    const scopes = ["personal:owner", "project:x"];
    expect(bruteForceIndex(copy.db).knn(query, 5, MODEL, visibleIn(scopes)).map((hit) => hit.id)).toEqual(exactTop(rows, query, 5, scopes));
  });
});

// ── vec0, without the library ──

const PLATFORM = "fixtureos";
const ARCH = "fx64";
const SPEC: ComponentSpec = {
  kind: "sqlite-vec", title: "sqlite-vec", version: "0.0.1", origins: ["http://127.0.0.1"], licences: [],
  entries: [],
  platforms: {
    [`${PLATFORM}-${ARCH}`]: [{
      type: "npm-tarball", package: "sqlite-vec-fixture@0.0.1", url: "http://127.0.0.1/x.tgz", size: 1, integrity: "sha512-x",
      extract: [{ from: "package/vec0.dylib", to: "vec0.dylib" }],
    }],
  },
};

/** A components folder with the sqlite-vec component in place or not. */
function components(state: "ready" | "no-marker" | "absent") {
  const root = mkdtempSync(join(tmpdir(), "omb-components-"));
  const folder = join(root, "sqlite-vec", SPEC.version, `${PLATFORM}-${ARCH}`);
  if (state !== "absent") {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "vec0.dylib"), "not a real library");
    if (state === "ready") writeFileSync(join(folder, READY_MARKER), "{}\n");
  }
  return { target: { root, platform: PLATFORM, arch: ARCH }, folder };
}

/** Records the SQL vec0 would run, answering the reads it is given. */
function recorder(answers: Record<string, Record<string, SQLInputValue>[]> = {}) {
  const calls: { sql: string; params: unknown }[] = [];
  const runner: SqlRunner = {
    exec: (sql) => { calls.push({ sql, params: undefined }); },
    run: (sql, params) => { calls.push({ sql, params }); },
    all: (sql, params) => {
      calls.push({ sql, params });
      return Object.entries(answers).find(([key]) => sql === key)?.[1] ?? [];
    },
  };
  return { runner, calls };
}

describe("vec0 loading", () => {
  it("takes the loadable only from the downloaded component, after its ready marker", () => {
    expect(vec0Path(components("absent").target, SPEC)).toBeNull();
    expect(vec0Path(components("no-marker").target, SPEC)).toBeNull();
    const ready = components("ready");
    expect(vec0Path(ready.target, SPEC)).toBe(join(ready.folder, "vec0.dylib"));
    expect(vec0Path(ready.target, { ...SPEC, platforms: {} })).toBeNull();
    expect(vec0Path({ ...ready.target, arch: "other" }, SPEC)).toBeNull();
  });

  it("falls back to brute force with the notice when the component is missing, and loads nothing", () => {
    const { hdb, dataDir, store } = open({ allowExtension: true });
    const loads: string[] = [];
    const index = openVectorIndex(hdb.db, { components: components("no-marker").target, spec: SPEC, modelId: MODEL, dataDir, load: (_db, path) => { loads.push(path); } });
    expect(index.kind).toBe("brute-force");
    expect(index.notice).toBe(NOTICES.missing);
    expect(loads).toEqual([]);
    // Search still answers.
    const rows = seed(store, 4, random(3));
    index.upsert(rows, MODEL, NOW);
    expect(index.knn(rows[2]!.vector, 1, MODEL, visibleIn(["personal:owner", "project:x"])).map((hit) => hit.id)).toEqual([rows[2]!.factId]);
  });

  it("falls back to brute force with the reason when the library fails to load", () => {
    const { hdb, dataDir } = open({ allowExtension: true });
    const { target, folder } = components("ready");
    const loads: string[] = [];
    const index = openVectorIndex(hdb.db, { components: target, spec: SPEC, modelId: MODEL, dataDir, load: (_db, path) => { loads.push(path); throw new Error("bad image"); } });
    expect(loads).toEqual([join(folder, "vec0.dylib")]);
    expect(index.kind).toBe("brute-force");
    expect(index.notice).toBe(NOTICES.failed("bad image"));
    // The real loader against the fake file fails the same way: no crash.
    const real = openVectorIndex(hdb.db, { components: target, spec: SPEC, modelId: MODEL, dataDir });
    expect(real.kind).toBe("brute-force");
    expect(real.notice).toMatch(/^sqlite-vec could not be loaded/);
  });

  it("falls back when hattera.db was opened without extension loading", () => {
    const { hdb, dataDir } = open();
    const index = openVectorIndex(hdb.db, { components: components("ready").target, spec: SPEC, modelId: MODEL, dataDir, load: () => undefined });
    expect(index.kind).toBe("brute-force");
    expect(index.notice).toMatch(/^sqlite-vec could not be loaded/);
  });

  it("turns extension loading off again after the one load, and SQL can never load one", () => {
    const { hdb, dataDir } = open({ allowExtension: true });
    const refuse = (db: DatabaseSync) => {
      expect(() => db.prepare("SELECT load_extension('/nowhere/vec0')").get()).toThrow(/not authorized/);
      expect(() => db.loadExtension("/nowhere/vec0")).toThrow(/not allowed/);
    };
    refuse(hdb.db);
    let during: string | null = null;
    const { runner } = recorder();
    const index = openVectorIndex(hdb.db, {
      components: components("ready").target, spec: SPEC, modelId: MODEL, dataDir, runner: () => runner,
      load: (db) => {
        // On for this call only: the method may load, SQL still may not.
        try { db.loadExtension("/nowhere/vec0"); } catch (error) { during = (error as Error).message; }
        expect(() => db.prepare("SELECT load_extension('/nowhere/vec0')").get()).toThrow(/not authorized/);
      },
    });
    expect(index.kind).toBe("vec0");
    expect(during).not.toMatch(/not allowed/);
    refuse(hdb.db);
  });

  it("falls back when the loaded library gives no vec0 module", () => {
    const { hdb, dataDir } = open({ allowExtension: true });
    const index = openVectorIndex(hdb.db, { components: components("ready").target, spec: SPEC, modelId: MODEL, dataDir, load: () => undefined });
    expect(index.kind).toBe("brute-force");
    expect(index.notice).toMatch(/no such module: vec0/);
    // vectors.db was detached again.
    expect(hdb.db.prepare("SELECT name FROM pragma_database_list WHERE name = 'vec'").all()).toEqual([]);
  });
});

describe("vec0 SQL (shape only; the library is not installed)", () => {
  const visible = visibleIn(["personal:owner", "project:x"]);

  it("lives in its own attached file, made on open and mirrored from fact_embedding", () => {
    const { hdb } = open();
    const vector = truncateAndNormalise(Array.from({ length: VECTOR_DIMS }, () => 1));
    const { runner, calls } = recorder({
      [VEC0_SQL.stale]: [{ id: 9 }],
      [VEC0_SQL.missing]: [{ id: 3, scope: "project:x", vector: new Uint8Array(vector.buffer) }],
    });
    vec0Index(hdb.db, runner, { vectorsFile: "/data/vectors.db", modelId: MODEL });
    expect(calls.map((call) => call.sql)).toEqual([VEC0_SQL.attach, VEC0_SQL.create, VEC0_SQL.stale, VEC0_SQL.delete, VEC0_SQL.missing, VEC0_SQL.delete, VEC0_SQL.insert]);
    expect(calls[0]!.params).toEqual({ vec_file: "/data/vectors.db" });
    expect(VEC0_SQL.create).toBe("CREATE VIRTUAL TABLE IF NOT EXISTS vec.fact_vec USING vec0(fact_id integer primary key, scope_key text partition key, embedding float[256])");
    expect(calls[3]!.params).toEqual([9n]);
    expect(calls[5]!.params).toEqual([3n]);
    expect((calls[6]!.params as unknown[]).slice(0, 2)).toEqual([3n, "project:x"]);
    expect(VECTORS_FILE).toBe("vectors.db");
  });

  it("upserts as a delete then an insert with BigInt ids, never INSERT OR REPLACE", () => {
    const { hdb, store } = open();
    const rows = seed(store, 2, random(5));
    const { runner, calls } = recorder();
    const index = vec0Index(hdb.db, runner, { vectorsFile: "/data/vectors.db", modelId: MODEL });
    calls.length = 0;
    index.upsert(rows, MODEL, NOW);
    expect(calls.map((call) => call.sql)).toEqual([VEC0_SQL.delete, VEC0_SQL.insert, VEC0_SQL.delete, VEC0_SQL.insert]);
    for (const call of calls) {
      const [id] = call.params as unknown[];
      expect(typeof id).toBe("bigint");
    }
    expect(Object.values(VEC0_SQL).map(String).join("\n")).not.toMatch(/INSERT\s+OR\s+REPLACE|REPLACE\s+INTO/i);
    // fact_embedding, the source of truth, has them too.
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact_embedding").get()).toEqual({ n: 2 });
    calls.length = 0;
    index.remove([rows[0]!.factId]);
    expect(calls).toEqual([{ sql: VEC0_SQL.delete, params: [BigInt(rows[0]!.factId)] }]);
  });

  it("merges and cuts KNN over several scopes after the visibility join, over-fetching", () => {
    const { hdb } = open();
    const { runner, calls } = recorder();
    const index = vec0Index(hdb.db, runner, { vectorsFile: "/data/vectors.db", modelId: MODEL });
    calls.length = 0;
    const query = truncateAndNormalise(Array.from({ length: VECTOR_DIMS }, () => 1));
    index.knn(query, 10, MODEL, visible);
    expect(calls).toHaveLength(1);
    const sql = calls[0]!.sql.replace(/\s+/g, " ");
    expect(sql).toMatch(/^WITH c AS MATERIALIZED \( SELECT fact_id, distance FROM vec\.fact_vec WHERE embedding MATCH \$vec_query AND k = \$vec_fetch AND scope_key IN \(SELECT value FROM json_each\(\$vec_scopes\)\) \)/);
    expect(sql).toContain("JOIN fact_embedding fe ON fe.fact_id = c.fact_id AND fe.model_id = $vec_model JOIN fact f ON f.id = c.fact_id");
    expect(sql).toContain(`WHERE ${visible.sql}`);
    expect(sql).toMatch(/ORDER BY c\.distance, c\.fact_id LIMIT \$vec_limit$/);
    // No LIMIT inside the vec0 query (refused alongside k), no cosine metric.
    expect(/MATERIALIZED \(([^)]*\([^)]*\)[^)]*)\)/.exec(sql)![1]).not.toMatch(/LIMIT/);
    expect(VEC0_SQL.create).not.toMatch(/cosine/);
    expect(calls[0]!.params).toMatchObject({ vec_fetch: 10 * VEC0_OVERFETCH, vec_limit: 10, vec_scopes: JSON.stringify(visible.scopes), vec_model: MODEL, vis_scopes: visible.params.vis_scopes });
    expect(index.knn(query, 10, MODEL, visibleIn([]))).toEqual([]);
  });

  it("drops the table, detaches and deletes vectors.db when cleared", () => {
    const { hdb, dataDir } = open();
    const file = join(dataDir, VECTORS_FILE);
    writeFileSync(file, "");
    const { runner, calls } = recorder();
    const index = vec0Index(hdb.db, runner, { vectorsFile: file, modelId: MODEL });
    calls.length = 0;
    index.clear();
    expect(calls.map((call) => call.sql)).toEqual([VEC0_SQL.drop, VEC0_SQL.detach]);
    expect(existsSync(file)).toBe(false);
  });

  it("removes a vec0 file an earlier run left when brute force turns off", () => {
    const { hdb, dataDir } = open({ allowExtension: true });
    const file = join(dataDir, VECTORS_FILE);
    writeFileSync(file, "left over");
    const index = openVectorIndex(hdb.db, { components: components("absent").target, spec: SPEC, modelId: MODEL, dataDir });
    index.clear();
    expect(existsSync(file)).toBe(false);
  });
});

// ── Nothing embedding-related ships with Hattera (owner decision 2026-12-16) ──

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EMBEDDING_PACKAGES = ["sqlite-vec", "onnxruntime-node", "onnxruntime-common", "onnxruntime-web", "@huggingface/transformers", "sharp"];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "dist", "dist-electron", "dist-native", "dist-server", "release"].includes(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(?:ts|tsx|mts|mjs|js|cjs)$/.test(name) && !/\.(?:test|spec)\.[a-z]+$/.test(name)) out.push(relative(ROOT, path).split(sep).join("/"));
  }
  return out;
}

describe("packaging", () => {
  it("lists no embedding package as a dependency, staged resource or bundle alias", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of EMBEDDING_PACKAGES) expect(Object.keys(manifest[field] ?? {}), `${field} ${name}`).not.toContain(name);
    }
    for (const file of ["electron-builder.yml", "scripts/bundle-server.mjs"]) {
      const text = readFileSync(join(ROOT, file), "utf8");
      for (const name of EMBEDDING_PACKAGES) expect(text.includes(name), `${file} names ${name}`).toBe(false);
    }
  });

  it("names a vec0 location nowhere outside the component manifest", () => {
    const files = ["server", "shared", "src", "scripts", "electron"].filter((dir) => existsSync(join(ROOT, dir))).flatMap((dir) => sources(join(ROOT, dir)));
    expect(files.length).toBeGreaterThan(500);
    const location = /vec0\.(?:dylib|so|dll)\b|getLoadablePath|sqlite-vec\/|(?:from\s+|import\(\s*|require\(\s*)["']sqlite-vec/;
    const offenders = files.filter((file) => !file.startsWith("server/knowledge/components/") && location.test(readFileSync(join(ROOT, file), "utf8")));
    expect(offenders).toEqual([]);
    // The check sees a location where one is named.
    expect(location.test(readFileSync(join(ROOT, "server/knowledge/components/manifest.ts"), "utf8"))).toBe(true);
  });
});
