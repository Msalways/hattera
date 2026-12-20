// K-15: edit, retract, "why", unmerge and the privacy delete, over a real
// hattera.db in a temporary data folder (the legacy files in the test's
// throwaway home). The extraction model is a script; nothing leaves this
// process.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { extractionAnswer } from "../testing/extraction-answer.ts";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { workspaceDir } from "../workspace.ts";
import { createKnowledgeCorrections, PRIVACY_DELETE_NOTICE, whyFact } from "./corrections.ts";
import { createPinnedMemory } from "./pinned.ts";
import { extractEpisodes } from "./extract.ts";
import { importLegacyMemory } from "./import-legacy.ts";
import { factFingerprint } from "./predicates.ts";
import { knowledgeGet, retrieve, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeReview, KnowledgeReviewError } from "./review.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./store.ts";

const NOW = Date.UTC(2026, 11, 15);
const OWNER_RUN: RetrievalRun = { kind: "session", id: "s-owner", role: "lead", audience: ["owner"], asOf: NOW };
const BUDGET = { maxFacts: 8, maxTokens: 1000 };
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function setup() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-corrections-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const store = createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 });
  return { hdb, store, corrections: createKnowledgeCorrections(hdb.db, store) };
}

function said(store: KnowledgeStore, text: string) {
  return store.addEpisode({ kind: "message", principal: "owner", trust: "owner", scope: "personal:owner", audience: ["owner"], occurredAt: NOW - 5_000, text }, "system:test");
}

const answer = (episode: number, quote: string, name: string, statement: string, terms: string[] = []) => extractionAnswer([{
  subject: { kind: "person", name }, predicate: "accountant_of", object: { kind: "principal", name: "owner" },
  statement, quote: { episode, text: quote }, valid_from: null, confidence: 0.9, terms,
}]);

async function learned(hdb: Hdb, store: KnowledgeStore, episode: number, quote: string, name: string, statement: string, terms: string[] = []) {
  const result = await extractEpisodes({ db: hdb.db, store, call: async () => answer(episode, quote, name, statement, terms) }, { episodeIds: [episode] });
  const id = result.factIds[0]!;
  createKnowledgeReview(hdb.db, store).acceptFact(id);
  return id;
}

/** Every row of every ordinary table, as text: where words could hide. */
function everyRow(hdb: Hdb): string {
  const tables = (hdb.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' AND name NOT LIKE '%fts%'").all() as { name: string }[]).map((row) => row.name);
  return tables.map((table) => JSON.stringify(hdb.db.prepare(`SELECT * FROM "${table}"`).all())).join("\n").toLowerCase();
}
const ftsHits = (hdb: Hdb, word: string) => [
  ...(hdb.db.prepare("SELECT rowid FROM fact_fts WHERE fact_fts MATCH ?").all(word) as unknown[]),
  ...(hdb.db.prepare("SELECT rowid FROM episode_fts WHERE episode_fts MATCH ?").all(word) as unknown[]),
];

describe("corrections on active knowledge (K-15)", () => {
  it("retract: the fact is not proposed again when its conversation is extracted once more (KS3)", async () => {
    const { hdb, store, corrections } = setup();
    const episode = said(store, "My accountant is Sam Okafor.");
    const fact = await learned(hdb, store, episode, "My accountant is Sam Okafor", "Sam Okafor", "Sam Okafor is the owner's accountant.");
    corrections.retract(fact);
    expect(hdb.db.prepare("SELECT status FROM fact WHERE id = ?").get(fact)).toEqual({ status: "retracted" });
    expect(hdb.db.prepare("SELECT 1 AS hit FROM never_infer WHERE fingerprint = ?").get(factFingerprint("Sam Okafor", "accountant_of", "owner"))).toEqual({ hit: 1 });
    // The same conversation again, in a new job.
    const again = said(store, "My accountant is Sam Okafor.");
    const replay = await extractEpisodes({ db: hdb.db, store, call: async () => answer(again, "My accountant is Sam Okafor", "Sam Okafor", "Sam Okafor is the owner's accountant.") },
      { episodeIds: [again] });
    expect(replay.factIds).toEqual([]);
    expect(replay.report.rejected.never_infer).toBe(1);
  });

  it("an owner's edit is held to the never-saved list too, and the fact it would replace stays", async () => {
    const { hdb, store, corrections } = setup();
    const episode = said(store, "My accountant is Sam Okafor.");
    const id = await learned(hdb, store, episode, "My accountant is Sam Okafor", "Sam Okafor", "Sam Okafor is the owner's accountant.");
    expect(() => corrections.edit(id, { statement: "Sam Okafor's portal password: hunter2-Xq9!" })).toThrow(/never keeps a password/);
    expect((hdb.db.prepare("SELECT status FROM fact WHERE id = ?").get(id) as { status: string }).status).toBe("active");
  });

  it("why: every active fact of a seeded set names an episode and its exact words, or is the owner's own", async () => {
    const { hdb, store, corrections } = setup();
    const facts = [];
    for (const [name, text] of [["Sam Okafor", "My accountant is Sam Okafor."], ["Ana Ruiz", "Ana Ruiz is my accountant now."], ["Lee Park", "I pay Lee Park to do the books."]] as const) {
      const episode = said(store, text);
      facts.push({ episode, id: await learned(hdb, store, episode, text.slice(0, text.length - 1), name, `${name} is the owner's accountant.`) });
    }
    const owned = corrections.edit(facts[0]!.id, { statement: "Sam Okafor did the owner's accounts until 2025." });
    const active = (hdb.db.prepare("SELECT id FROM fact WHERE status = 'active' ORDER BY id").all() as { id: number }[]).map((row) => row.id);
    expect(active).toEqual([facts[1]!.id, facts[2]!.id, owned]);
    for (const id of active) {
      const why = whyFact(hdb.db, "owner", id);
      if (id === owned) expect(why).toMatchObject({ ownerEdit: true, sources: [] });
      else {
        const { episode } = facts.find((fact) => fact.id === id)!;
        const text = (hdb.db.prepare("SELECT text FROM episode WHERE id = ?").get(episode) as { text: string }).text;
        expect(why.sources).toHaveLength(1);
        expect(why.sources[0]!.episodeId).toBe(episode);
        expect(text).toContain(why.sources[0]!.span);
      }
    }
    expect(() => whyFact(hdb.db, { kind: "run", role: "lead", audience: ["owner"] }, owned)).toThrow(KnowledgeReviewError);
  });

  it("edit: the owner's wording supersedes the fact and ranks as confirmed", async () => {
    const { hdb, store, corrections } = setup();
    const episode = said(store, "My accountant is Sam Okafor.");
    const fact = await learned(hdb, store, episode, "My accountant is Sam Okafor", "Sam Okafor", "Sam Okafor is the owner's accountant.");
    const owned = corrections.edit(fact, { statement: "Sam Okafor is the owner's tax adviser." });
    expect(hdb.db.prepare("SELECT status, superseded_by FROM fact WHERE id = ?").get(fact)).toEqual({ status: "superseded", superseded_by: owned });
    expect(hdb.db.prepare("SELECT status, trust FROM fact WHERE id = ?").get(owned)).toEqual({ status: "active", trust: "owner" });
    const slice = retrieve(hdb.db, OWNER_RUN, "Sam Okafor tax adviser", "tool", BUDGET, { now: () => NOW });
    expect(slice.served[0]).toBe(`f:${owned}`);
    expect(slice.text).toContain("was: ");
  });

  it("unmerge: the entity stands alone again", () => {
    const { hdb, store, corrections } = setup();
    const a = store.addEntity({ kind: "person", name: "Priya Shah", scope: "personal:owner" }, "system:test");
    const b = store.addEntity({ kind: "person", name: "Pree", scope: "personal:owner" }, "system:test");
    store.mergeEntities([b], a, "owner");
    corrections.unmerge(b);
    expect(hdb.db.prepare("SELECT merged_into FROM entity WHERE id = ?").get(b)).toEqual({ merged_into: null });
  });
});

describe("privacy delete (K-15)", () => {
  it("says plainly what it does not reach: earlier backups, the v1 memory files and the chat history", () => {
    expect(PRIVACY_DELETE_NOTICE).toMatch(/Backups of hattera\.db taken before now still hold them/);
    expect(PRIVACY_DELETE_NOTICE).toContain("MEMORY.md");
    expect(PRIVACY_DELETE_NOTICE).toContain("About me");
    expect(PRIVACY_DELETE_NOTICE).toContain("team memory");
    expect(PRIVACY_DELETE_NOTICE).toContain("chat history (messages.db)");
    expect(PRIVACY_DELETE_NOTICE).toMatch(/this delete does not touch them/);
    // The Settings text says the same next to the confirm button.
    const en = JSON.parse(readFileSync(fileURLToPath(new URL("../../src/locales/en.json", import.meta.url)), "utf8")) as Record<string, string>;
    expect(en["settings.knowledge.deleteOutside"]).toMatch(/MEMORY\.md.*chat history.*does not touch them/);
  });

  it("leaves the words in no table, no FTS index and no ledger row, and the fact found nowhere", async () => {
    const { hdb, store, corrections } = setup();
    const text = "Zara Quill keeps the Brightwater trust papers for me.";
    const episode = said(store, text);
    const fact = await learned(hdb, store, episode, "Zara Quill keeps the Brightwater trust papers", "Zara Quill", "Zara Quill is the owner's Brightwater trustee.", ["fiduciary", "estate"]);
    hdb.db.prepare("INSERT INTO entity_alias (entity_id, alias, normalised_alias, source) SELECT subject_entity_id, 'Zee Quill', 'zee quill', 'test' FROM fact WHERE id = ?").run(fact);
    const keep = said(store, "My dentist is on Harbour Road.");
    // A frozen session core that served the fact (K-11's knowledge_session
    // and session_served, migration 0054), and one that did not.
    const session = hdb.db.prepare(`INSERT INTO knowledge_session (id, session_key, epoch, role_id, audience_json, project, started_at, budget_tokens, core_text, core_tokens, cut_count, snapshot_json)
      VALUES (?, ?, 1, 'lead', '["owner"]', NULL, ?, 1200, ?, 12, 0, '[]')`);
    session.run("s1", "key-1", NOW, `[f1] Zara Quill is the owner's Brightwater trustee.`);
    session.run("s2", "key-2", NOW, "nothing deleted here");
    hdb.db.prepare("INSERT INTO session_served (session_id, fact_id, moment, short_id, served_at) VALUES ('s1', ?, 'pin', 1, ?)").run(fact, NOW);
    retrieve(hdb.db, OWNER_RUN, "Brightwater trustee", "tool", BUDGET, { now: () => NOW });

    const words = ["brightwater", "zara", "quill", "fiduciary", "zee"];
    expect(words.every((word) => everyRow(hdb).includes(word))).toBe(true);
    expect(corrections.previewDelete({ factIds: [fact] })).toEqual({ facts: 1, episodes: 1, notice: PRIVACY_DELETE_NOTICE });
    expect(PRIVACY_DELETE_NOTICE).toMatch(/[Bb]ackups .* taken before now still hold/);

    const report = corrections.privacyDelete({ factIds: [fact] });
    expect(report).toMatchObject({ facts: [fact], episodes: [episode], sessions: 1, notice: PRIVACY_DELETE_NOTICE });
    const rows = everyRow(hdb);
    for (const word of words) {
      expect(rows, word).not.toContain(word);
      expect(ftsHits(hdb, word), word).toEqual([]);
    }
    hdb.db.exec("INSERT INTO fact_fts(fact_fts) VALUES ('integrity-check'); INSERT INTO episode_fts(episode_fts) VALUES ('integrity-check')");
    expect(hdb.db.prepare("SELECT core_text FROM knowledge_session ORDER BY id").all()).toEqual([{ core_text: "" }, { core_text: "nothing deleted here" }]);
    const ledger = hdb.db.prepare("SELECT action, detail_json FROM knowledge_ledger WHERE action = 'privacy.delete'").all() as { action: string; detail_json: string }[];
    expect(ledger).toHaveLength(1);
    expect(JSON.parse(ledger[0]!.detail_json)).toMatchObject({ facts: [fact], episodes: [episode] });
    expect(hdb.db.prepare("SELECT 1 AS hit FROM never_infer WHERE fingerprint = ?").get(factFingerprint("Zara Quill", "accountant_of", "owner"))).toEqual({ hit: 1 });

    // Searching for it: nothing.
    expect(retrieve(hdb.db, OWNER_RUN, "Brightwater trustee Zara Quill", "tool", BUDGET, { now: () => NOW }).served).toEqual([]);
    expect(knowledgeGet(hdb.db, OWNER_RUN, `f:${fact}`, BUDGET).found).toBe(false);
    expect(knowledgeGet(hdb.db, OWNER_RUN, `ep:${episode}`, BUDGET).found).toBe(false);
    expect(hdb.db.prepare("SELECT text FROM episode WHERE id = ?").get(keep)).toEqual({ text: "My dentist is on Harbour Road." });
    // A deleted row never changes again.
    expect(() => hdb.db.prepare("UPDATE fact SET status = 'active' WHERE id = ?").run(fact)).toThrow(/never edited in place/);
    expect(() => hdb.db.prepare("UPDATE episode SET text = 'back' WHERE id = ?").run(episode)).toThrow(/immutable/);
  });

  it("clears a frozen memory index that showed the deleted fact, though the index served no fact in full (M9)", async () => {
    const { hdb, store, corrections } = setup();
    const episode = said(store, "Zara Quill keeps the Brightwater trust papers.");
    const fact = await learned(hdb, store, episode, "Zara Quill keeps the Brightwater trust papers", "Zara Quill", "Zara Quill is the owner's Brightwater trustee.");
    const core = createPinnedMemory(hdb.db, { now: () => NOW }).sessionCore({ key: "lead/thread/engine", botId: "lead", fresh: true, role: "lead", audience: ["owner"] });
    expect(core.text).toContain("Zara Quill");
    expect(hdb.db.prepare("SELECT count(*) AS n FROM session_served").get()).toEqual({ n: 0 });
    expect(corrections.privacyDelete({ factIds: [fact] })).toMatchObject({ sessions: 1 });
    expect(hdb.db.prepare("SELECT core_text FROM knowledge_session").all()).toEqual([{ core_text: "" }]);
  });

  it("keeps a fact two episodes support when one is deleted, without that episode's words", () => {
    const { hdb, store, corrections } = setup();
    const first = said(store, "Sam Okafor does my taxes, says the Larchmont letter.");
    const second = said(store, "Sam Okafor files my taxes every April.");
    const subject = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
    const span = (episode: number, text: string, quote: string) => ({ episodeId: episode, quotedSpan: quote, start: text.indexOf(quote), end: text.indexOf(quote) + quote.length });
    const both = store.addFact({ subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: "Sam Okafor does the owner's taxes.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" },
    [span(first, "Sam Okafor does my taxes, says the Larchmont letter.", "Sam Okafor does my taxes, says the Larchmont letter"), span(second, "Sam Okafor files my taxes every April.", "Sam Okafor files my taxes")], "system:extract");
    const only = store.addFact({ subjectEntityId: subject, predicate: "accountant_of", object: { literal: "Larchmont" }, statement: "Sam Okafor wrote the Larchmont letter.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" }, [span(first, "Sam Okafor does my taxes, says the Larchmont letter.", "the Larchmont letter")], "system:extract");

    const report = corrections.privacyDelete({ episodeIds: [first] });
    expect(report.facts).toEqual([only]);
    expect(hdb.db.prepare("SELECT status, statement FROM fact WHERE id = ?").get(both)).toEqual({ status: "active", statement: "Sam Okafor does the owner's taxes." });
    expect(whyFact(hdb.db, "owner", both).sources.map((source) => source.episodeId)).toEqual([second]);
    expect(everyRow(hdb)).not.toContain("larchmont");
    expect(retrieve(hdb.db, OWNER_RUN, "Sam Okafor taxes", "tool", BUDGET, { now: () => NOW }).served).toContain(`f:${both}`);
    // The subject still has a live fact: its name stays.
    expect(hdb.db.prepare("SELECT canonical_name FROM entity WHERE id = ?").get(subject)).toEqual({ canonical_name: "Sam Okafor" });
  });

  it("clears an imported v1 line's words and keeps its hash, so a re-import does not bring it back", () => {
    const { hdb, store, corrections } = setup();
    mkdirSync(workspaceDir("bot-a"), { recursive: true });
    writeFileSync(join(workspaceDir("bot-a"), "MEMORY.md"), "- 2026-10-01 · The owner banks with Quellmont\n");
    const sources = { botIds: ["bot-a"], aboutMe: "", team: null, removed: [], learned: [] };
    importLegacyMemory(hdb.db, store, sources);
    const episode = (hdb.db.prepare("SELECT id FROM episode WHERE scope = 'legacy:bot-a'").get() as { id: number }).id;
    corrections.privacyDelete({ episodeIds: [episode] });
    expect(everyRow(hdb)).not.toContain("quellmont");
    expect(hdb.db.prepare("SELECT count(*) AS n FROM legacy_import WHERE episode_id = ?").get(episode)).toEqual({ n: 1 });
    expect(importLegacyMemory(hdb.db, store, sources).added).toEqual({});
    expect(everyRow(hdb)).not.toContain("quellmont");
  });

  it("settles open review items that name a deleted fact, and is the owner's only", async () => {
    const { hdb, store, corrections } = setup();
    const a = said(store, "Leeds is home.");
    const b = said(store, "York is home.");
    const subject = store.addEntity({ kind: "person", name: "Owner Home", scope: "personal:owner" }, "system:test");
    const make = (episode: number, text: string) => store.addFact({ subjectEntityId: subject, predicate: "lives_in", object: { literal: text }, statement: text,
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.8, trust: "owner" }, [{ episodeId: episode, quotedSpan: text, start: 0, end: text.length }], "system:extract");
    const [older, newer] = [make(a, "Leeds is home."), make(b, "York is home.")];
    const item = store.addReview("conflict", { factIds: [older, newer] }, "system:test");
    corrections.privacyDelete({ factIds: [newer] });
    expect(hdb.db.prepare("SELECT status FROM memory_review WHERE id = ?").get(item)).toEqual({ status: "rejected" });
    expect(() => store.privacyDelete({ factIds: [older], episodeIds: [], entityIds: [], neverInfer: [] }, "bot:x" as "owner")).toThrow(/Only the owner/);
    expect(() => corrections.privacyDelete({ factIds: [newer] })).toThrow(/no fact/);
  });
});
