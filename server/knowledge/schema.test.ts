// K-01: the knowledge core tables (migration 0047) and the store, the only
// writer. Every test opens hattera.db in its own temporary data folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { createKnowledgeStore, KnowledgeStoreError, type KnowledgeStore, type NewFact } from "./store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): { hdb: Hdb; store: KnowledgeStore } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-")), appVersion: "9.9.9", now: () => new Date(1_000) });
  opened.push(hdb);
  return { hdb, store: createKnowledgeStore(hdb.db, { now: () => 2_000 }) };
}

const TEXT = "My accountant is Sam Okafor and he does my taxes.";

function seed(store: KnowledgeStore) {
  const episodeId = store.addEpisode({ kind: "message", sourceRef: "msg-1", principal: "owner", trust: "owner", scope: "personal:owner", occurredAt: 1_500, text: TEXT, audience: ["owner"] }, "system:test");
  const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:test");
  const sam = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner", aliases: [{ alias: "Sam O.", source: "test" }] }, "system:test");
  const start = TEXT.indexOf("My accountant is Sam Okafor");
  const source = { episodeId, quotedSpan: "My accountant is Sam Okafor", start, end: start + "My accountant is Sam Okafor".length };
  const fact: NewFact = {
    subjectEntityId: sam, predicate: "accountant_of", object: { entityId: owner }, statement: "Sam Okafor is the owner's accountant.",
    scope: "personal:owner", audience: ["owner"], confidence: 0.9, trust: "owner", terms: { extractorVersion: "x1", terms: ["taxes", "bookkeeper"] },
  };
  return { episodeId, owner, sam, source, fact };
}

const tables = (hdb: Hdb) => (hdb.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as { name: string }[]).map((row) => row.name);
const ftsFacts = (hdb: Hdb, query: string) => (hdb.db.prepare("SELECT rowid FROM fact_fts WHERE fact_fts MATCH ? ORDER BY rowid").all(query) as { rowid: number }[]).map((row) => row.rowid);
const ledgerRows = (hdb: Hdb) => hdb.db.prepare("SELECT actor, action, target_kind, target_id, detail_json FROM knowledge_ledger ORDER BY id").all() as { actor: string; action: string; target_kind: string; target_id: string; detail_json: string }[];
const count = (hdb: Hdb, table: string) => (hdb.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("knowledge core schema (K-01, migration 0047)", () => {
  it("a fresh hattera.db opens at 0047 or later with every knowledge table", () => {
    const { hdb } = open();
    expect(HDB_MIGRATIONS.some((migration) => migration.number === 47 && migration.name === "0047_knowledge_core")).toBe(true);
    expect(hdb.schemaVersion).toBeGreaterThanOrEqual(47);
    expect((hdb.db.prepare("SELECT number FROM migrations WHERE number = 47").get() as { number: number } | undefined)?.number).toBe(47);
    expect(tables(hdb)).toEqual(expect.arrayContaining([
      "episode", "episode_audience", "episode_fts", "entity", "entity_alias", "fact", "fact_audience", "fact_source", "fact_terms",
      "fact_fts", "fact_fts_source", "memory_review", "never_infer", "knowledge_ledger",
    ]));
  });

  it("refuses a fact with no source unless the owner wrote it", () => {
    const { hdb, store } = open();
    const { fact } = seed(store);
    expect(() => store.addFact(fact, [], "system:extract")).toThrow(KnowledgeStoreError);
    expect(() => store.addFact(fact, [], "bot:lead")).toThrow(/at least one source episode/);
    expect(count(hdb, "fact")).toBe(0);
    const id = store.addFact({ ...fact, status: "active" }, [], "owner");
    expect(hdb.db.prepare("SELECT status FROM fact WHERE id = ?").get(id)).toEqual({ status: "active" });
    expect(JSON.parse(ledgerRows(hdb).at(-1)!.detail_json)).toMatchObject({ ownerEdit: true, sources: [] });
  });

  it("keeps a sourced fact with its span, audience and terms, and refuses a span that is not the episode's text", () => {
    const { hdb, store } = open();
    const { fact, source } = seed(store);
    const id = store.addFact(fact, [source], "system:extract");
    expect(hdb.db.prepare("SELECT quoted_span, span_start, span_end FROM fact_source WHERE fact_id = ?").get(id)).toEqual({ quoted_span: source.quotedSpan, span_start: source.start, span_end: source.end });
    expect(hdb.db.prepare("SELECT principal FROM fact_audience WHERE fact_id = ?").all(id)).toEqual([{ principal: "owner" }]);
    expect(hdb.db.prepare("SELECT status FROM fact WHERE id = ?").get(id)).toEqual({ status: "proposed" });

    expect(() => store.addFact(fact, [{ ...source, quotedSpan: "My accountant is Sam" }], "system:extract")).toThrow(/quoted span/);
    expect(() => store.addFact(fact, [{ ...source, episodeId: 999 }], "system:extract")).toThrow(/does not exist/);
    expect(count(hdb, "fact")).toBe(1);
  });

  it("refuses an UPDATE that edits a fact's statement and allows its status", () => {
    const { hdb, store } = open();
    const { fact, source } = seed(store);
    const id = store.addFact(fact, [source], "system:extract");
    for (const change of ["statement = 'Sam is a plumber.'", "predicate = 'plumber_of'", "scope = 'personal:other'", "trust = 'bot'", "valid_from = 5"]) {
      expect(() => hdb.db.prepare(`UPDATE fact SET ${change} WHERE id = ?`).run(id)).toThrow(/never edited in place/);
    }
    store.setStatus(id, "active", "owner");
    hdb.db.prepare("UPDATE fact SET confidence = 0.5, pinned = 1, tier = 'cold', last_served_at = 9 WHERE id = ?").run(id);
    expect(hdb.db.prepare("SELECT statement, status, confidence, pinned, tier FROM fact WHERE id = ?").get(id))
      .toEqual({ statement: fact.statement, status: "active", confidence: 0.5, pinned: 1, tier: "cold" });
  });

  it("supersedes a fact by status, closing its validity, and records each change in the ledger", () => {
    const { hdb, store } = open();
    const { fact, source } = seed(store);
    const old = store.addFact({ ...fact, status: "active" }, [source], "system:extract");
    const successor = store.addFact({ ...fact, statement: "Sam Okafor is the owner's former accountant." , status: "active" }, [source], "system:extract");
    expect(() => store.setStatus(old, "superseded", "system:conflicts")).toThrow(/names the fact that replaces it/);
    store.setStatus(old, "superseded", "system:conflicts", { supersededBy: successor, validTo: 1_800 });
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to, retired_at FROM fact WHERE id = ?").get(old)).toEqual({ status: "superseded", superseded_by: successor, valid_to: 1_800, retired_at: 2_000 });
    expect(() => store.setStatus(404, "retracted", "owner")).toThrow(/does not exist/);
    const last = ledgerRows(hdb).at(-1)!;
    expect(last).toMatchObject({ actor: "system:conflicts", action: "fact.status", target_kind: "fact", target_id: String(old) });
    expect(JSON.parse(last.detail_json)).toEqual({ from: "active", to: "superseded", supersededBy: successor, validTo: 1_800 });
  });

  it("keeps the ledger append-only, and free of episode text, statements, names and terms", () => {
    const { hdb, store } = open();
    const { fact, source } = seed(store);
    store.addFact(fact, [source], "system:extract");
    expect(() => hdb.db.exec("UPDATE knowledge_ledger SET actor = 'owner'")).toThrow(/knowledge_ledger is append-only/);
    expect(() => hdb.db.exec("DELETE FROM knowledge_ledger")).toThrow(/knowledge_ledger is append-only/);
    const rows = ledgerRows(hdb);
    expect(rows.map((row) => row.action)).toEqual(["episode.add", "entity.add", "entity.add", "fact.add"]);
    const all = JSON.stringify(rows);
    for (const secret of ["accountant is", "Okafor", "Sam O.", "taxes", "bookkeeper"]) expect(all).not.toContain(secret);
  });

  it("keeps an episode immutable except its text, and its FTS rows in step", () => {
    const { hdb, store } = open();
    const { episodeId } = seed(store);
    expect(() => hdb.db.prepare("UPDATE episode SET scope = 'legacy:bot' WHERE id = ?").run(episodeId)).toThrow(/episode is immutable/);
    const match = (query: string) => (hdb.db.prepare("SELECT rowid FROM episode_fts WHERE episode_fts MATCH ?").all(query) as { rowid: number }[]).map((row) => row.rowid);
    expect(match("okafor")).toEqual([episodeId]);
    hdb.db.prepare("UPDATE episode SET text = '' WHERE id = ?").run(episodeId);
    expect(match("okafor")).toEqual([]);
    hdb.db.exec("INSERT INTO episode_fts(episode_fts) VALUES ('integrity-check')");
  });

  it("indexes a fact's statement, its subject's aliases and its terms, and follows inserts and status changes", () => {
    const { hdb, store } = open();
    const { fact, source, sam } = seed(store);
    const id = store.addFact(fact, [source], "system:extract");
    expect(ftsFacts(hdb, "accountant")).toEqual([id]);
    expect(ftsFacts(hdb, "bookkeeper")).toEqual([id]);
    expect(ftsFacts(hdb, "aliases:o")).toEqual([id]);
    expect(ftsFacts(hdb, "statement:bookkeeper")).toEqual([]);

    // A new alias of the subject reaches its facts.
    hdb.db.prepare("INSERT INTO entity_alias (entity_id, alias, normalised_alias, source) VALUES (?, 'Sammy', 'sammy', 'test')").run(sam);
    expect(ftsFacts(hdb, "sammy")).toEqual([id]);

    store.setStatus(id, "active", "owner");
    expect(ftsFacts(hdb, "accountant")).toEqual([id]);
    store.setStatus(id, "retracted", "owner");
    expect(ftsFacts(hdb, "accountant")).toEqual([]);
    expect(ftsFacts(hdb, "sammy")).toEqual([]);
    store.setStatus(id, "active", "owner");
    expect(ftsFacts(hdb, "bookkeeper")).toEqual([id]);
    expect(hdb.db.prepare("SELECT retired_at FROM fact WHERE id = ?").get(id)).toEqual({ retired_at: null });

    hdb.db.exec("INSERT INTO fact_fts(fact_fts) VALUES ('integrity-check')");
    // The index is derived: a rebuild gives the same answers (K-7).
    hdb.db.exec("INSERT INTO fact_fts(fact_fts) VALUES ('rebuild')");
    expect(ftsFacts(hdb, "sammy")).toEqual([id]);
    expect(ftsFacts(hdb, "accountant")).toEqual([id]);
  });

  it("rolls a fact back with its ledger row when the write fails after the fact insert", () => {
    const { hdb, store } = open();
    const { fact, source } = seed(store);
    const ledgerBefore = count(hdb, "knowledge_ledger");
    hdb.db.exec("CREATE TEMP TRIGGER fail_ledger BEFORE INSERT ON knowledge_ledger WHEN NEW.action = 'fact.add' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    expect(() => store.addFact(fact, [source], "system:extract")).toThrow(/injected failure/);
    expect(hdb.db.isTransaction).toBe(false);
    for (const table of ["fact", "fact_source", "fact_audience", "fact_terms"]) expect(count(hdb, table)).toBe(0);
    expect(count(hdb, "knowledge_ledger")).toBe(ledgerBefore);
    expect(ftsFacts(hdb, "accountant")).toEqual([]);

    hdb.db.exec("DROP TRIGGER fail_ledger");
    const id = store.addFact(fact, [source], "system:extract");
    expect(ftsFacts(hdb, "accountant")).toEqual([id]);
    expect(count(hdb, "knowledge_ledger")).toBe(ledgerBefore + 1);
  });

  it("counts episodes and facts per scope and status", () => {
    const { store } = open();
    expect(store.counts()).toEqual({ totals: { episodes: 0, facts: { proposed: 0, active: 0, superseded: 0, retracted: 0, stale: 0, orphaned: 0 } }, scopes: [] });
    const { fact, source } = seed(store);
    store.addFact(fact, [source], "system:extract");
    store.addEpisode({ kind: "import", principal: "owner", trust: "owner", scope: "legacy:bot-1", occurredAt: 1, text: "old note", audience: ["owner"] }, "system:import");
    const counts = store.counts();
    expect(counts.totals).toEqual({ episodes: 2, facts: { proposed: 1, active: 0, superseded: 0, retracted: 0, stale: 0, orphaned: 0 } });
    expect(counts.scopes.map((entry) => [entry.scope, entry.episodes, entry.facts.proposed])).toEqual([["legacy:bot-1", 1, 0], ["personal:owner", 1, 1]]);
  });

  it("refuses a scope, trust or audience it does not know", () => {
    const { store } = open();
    const episode = { kind: "message" as const, principal: "owner", trust: "owner" as const, scope: "personal:owner", occurredAt: 1, text: "hi", audience: ["owner"] };
    expect(() => store.addEpisode({ ...episode, scope: "secret:owner" }, "owner")).toThrow(/not a knowledge scope/);
    expect(() => store.addEpisode({ ...episode, audience: [] }, "owner")).toThrow(/at least one principal/);
    expect(() => store.addEpisode({ ...episode, trust: "nobody" as never }, "owner")).toThrow(/Unknown trust/);
  });
});
