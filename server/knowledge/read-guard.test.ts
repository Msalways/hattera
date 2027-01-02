// K-10: the single read path guard (invariant K-2). No source file outside
// the knowledge store, retrieve(), and the import and extraction writers
// may hold SQL that touches the knowledge tables, so a new feature cannot
// read facts or episodes around the audience filter. A reader belongs in
// retrieve.ts and in the registry (read-paths.ts), where the canary suite
// runs it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCANNED = ["server", "shared", "src", "scripts", "electron"];
const SOURCE = /\.(?:ts|tsx|mts|mjs|js|cjs)$/;
const TESTS = /\.(?:test|spec)\.[a-z]+$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "dist-electron", "dist-native", "dist-server", "vendor", "resources", "release"]);

/** Tables only the allowed files may name in SQL. */
const GUARDED = ["fact", "episode", "fact_fts", "fact_fts_source", "episode_fts", "fact_terms", "fact_vec", "fact_embedding"];
const SQL_TOUCH = new RegExp(String.raw`\b(?:from|join|into|update|delete\s+from|table)\s+["\`\[]?(${GUARDED.join("|")})\b(?![\w-])`, "gi");

/** Who may, and why. Every entry must exist, so the list cannot go stale. */
const ALLOWED: Record<string, string> = {
  "server/knowledge/store.ts": "the only writer (K-01)",
  "server/knowledge/retrieve.ts": "the one read path (K-07), under the audience filter",
  "server/knowledge/import-legacy.ts": "the legacy import writer (K-02)",
  "server/knowledge/episodes.ts": "the chat intake writer (K-03): queues its own lane's episodes for extraction",
  "server/knowledge/jobs.ts": "the extraction job queue (K-03)",
  "server/knowledge/extract.ts": "the extraction writer (K-05): reads a job's episodes and the active facts its prompt names, writes proposed facts",
  "server/knowledge/corrections.ts": "the owner's corrections and privacy delete (K-15): plans what goes, owner in person only",
  "server/knowledge/review.ts": "the owner's review list and actions (K-14), refused to any audience but the owner",
  "server/knowledge/held-rules.ts": "moves an owner's held standing rules into a project's scope when it is registered (benchmark fix F2), as the extraction writer files them",
  "server/knowledge/setup-rules.ts": "the owner's rules brought in from an existing setup: files them, and finds them by their key to reword or take back; owner in person only",
  "server/knowledge/conflicts.ts": "the extraction conflict check (K-06): reads a job's new facts and their active rivals for the one conflict call",
  "server/knowledge/eval/run.ts": "the offline eval (K-08), on its own throwaway hattera.db: removes enrichment terms for the statement-only arm",
  "server/knowledge/vector-index.ts": "the vector index (K-16): writes fact_embedding and the vec0 mirror; every KNN runs under the visibility fragment retrieve() passes",
  "server/knowledge/embeddings.ts": "the vector search add-on's backfill (K-19): reads facts' own text to embed them, writes only their vectors",
  "server/hdb/migrations/": "the schema: tables, indexes and the FTS triggers",
};

/** Guarded tables named in SQL in `text`, as `table@line`. */
export function sqlTouches(text: string): string[] {
  const hits: string[] = [];
  for (const match of text.matchAll(SQL_TOUCH)) {
    hits.push(`${match[1]!.toLowerCase()}@${text.slice(0, match.index).split("\n").length}`);
  }
  return hits;
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (SOURCE.test(name) && !TESTS.test(name)) out.push(relative(ROOT, path).split(sep).join("/"));
  }
  return out;
}

const allowed = (file: string) => Object.keys(ALLOWED).some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));

describe("single read path guard (K-10)", () => {
  it("finds no SQL on the knowledge tables outside the store, retrieve() and the writers", () => {
    const files = SCANNED.filter((dir) => existsSync(join(ROOT, dir))).flatMap((dir) => sources(join(ROOT, dir)));
    // The scan reaches the code base, and sees the SQL the allowed files hold.
    expect(files.length).toBeGreaterThan(500);
    expect(files).toEqual(expect.arrayContaining(["server/runtime.ts", "server/knowledge/store.ts", "server/routing/delegate.ts"]));
    expect(sqlTouches(readFileSync(join(ROOT, "server/knowledge/store.ts"), "utf8")).length).toBeGreaterThan(0);
    expect(sqlTouches(readFileSync(join(ROOT, "server/knowledge/retrieve.ts"), "utf8")).length).toBeGreaterThan(0);
    const offenders = files
      .filter((file) => !allowed(file))
      .flatMap((file) => sqlTouches(readFileSync(join(ROOT, file), "utf8")).map((hit) => `${file}: ${hit}`));
    expect(offenders).toEqual([]);
  });

  it("lists only files that exist, each with its reason", () => {
    for (const [entry, why] of Object.entries(ALLOWED)) {
      expect(existsSync(join(ROOT, entry)), entry).toBe(true);
      expect(why.length).toBeGreaterThan(0);
    }
  });

  it("catches a deliberately broken read path", () => {
    const broken = [
      'const rows = db.prepare("SELECT statement FROM fact WHERE scope = ?").all(scope);',
      "db.prepare(`SELECT e.text FROM episode e JOIN episode_audience a ON a.episode_id = e.id`).all();",
      'db.exec("select rowid from fact_fts where fact_fts match \'x\'");',
      "UPDATE fact SET status = 'active'",
      'INSERT INTO fact_terms (fact_id) VALUES (1)',
      'SELECT * FROM "fact_embedding"',
    ].join("\n");
    expect(sqlTouches(broken)).toEqual(["fact@1", "episode@2", "fact_fts@3", "fact@4", "fact_terms@5", "fact_embedding@6"]);
  });

  it("leaves other tables and plain words alone", () => {
    const fine = [
      'db.prepare("SELECT * FROM fact_source WHERE fact_id = ?")',
      'db.prepare("SELECT * FROM episode_audience")',
      "// a fact from the user, an episode of the show",
      'db.prepare("SELECT * FROM retrieval_receipt")',
    ].join("\n");
    expect(sqlTouches(fine)).toEqual([]);
  });
});
