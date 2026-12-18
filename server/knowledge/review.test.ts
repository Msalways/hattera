// K-14: the owner's review of proposed facts, merges and conflicts, over a
// real hattera.db in a temporary data folder. The extraction model is a
// script; nothing leaves this process.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { extractionAnswer } from "../testing/extraction-answer.ts";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { extractEpisodes } from "./extract.ts";
import { factFingerprint } from "./predicates.ts";
import { retrieve } from "./retrieve.ts";
import { createKnowledgeReview, KnowledgeReviewError, reviewCounts, reviewList } from "./review.ts";
import { createKnowledgeStore, KnowledgeStoreError, type KnowledgeStore } from "./store.ts";

const NOW = Date.UTC(2026, 11, 15);
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function setup() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-review-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const store = createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 });
  return { hdb, store, review: createKnowledgeReview(hdb.db, store) };
}

const TEXT = "My accountant is Sam Okafor. He does my returns every April.";

function said(store: KnowledgeStore, text = TEXT, who: { principal: string; trust: "owner" | "peer"; scope: string; audience: string[] } =
  { principal: "owner", trust: "owner", scope: "personal:owner", audience: ["owner"] }) {
  return store.addEpisode({ kind: "message", principal: who.principal, trust: who.trust, scope: who.scope, audience: who.audience, occurredAt: NOW - 5_000, text }, "system:test");
}

/** A proposed fact with its source span, as extraction leaves it. */
function proposed(store: KnowledgeStore, episodeId: number, options: { statement?: string; quote?: string; subject?: number; scope?: string; audience?: string[]; sensitivity?: "normal" | "health"; text?: string } = {}) {
  const text = options.text ?? TEXT;
  const quote = options.quote ?? "My accountant is Sam Okafor";
  const subject = options.subject ?? store.addEntity({ kind: "person", name: "Sam Okafor", scope: options.scope ?? "personal:owner", aliases: [{ alias: "Sam O.", source: "test" }] }, "system:test");
  return store.addFact({
    subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: options.statement ?? "Sam Okafor is the owner's accountant.",
    scope: options.scope ?? "personal:owner", audience: options.audience ?? ["owner"], confidence: 0.8, trust: "owner", sensitivity: options.sensitivity ?? "normal",
  }, [{ episodeId, quotedSpan: quote, start: text.indexOf(quote), end: text.indexOf(quote) + quote.length }], "system:extract");
}

const status = (hdb: Hdb, id: number) => hdb.db.prepare("SELECT status, superseded_by, valid_to, pinned FROM fact WHERE id = ?").get(id) as
  { status: string; superseded_by: number | null; valid_to: number | null; pinned: number };
const ledgerSince = (hdb: Hdb, after: number) => (hdb.db.prepare("SELECT action FROM knowledge_ledger WHERE id > ? ORDER BY id").all(after) as { action: string }[]).map((row) => row.action);
const lastLedger = (hdb: Hdb) => Number((hdb.db.prepare("SELECT coalesce(max(id), 0) AS id FROM knowledge_ledger").get() as { id: number }).id);

describe("the review list (K-14)", () => {
  it("groups proposed facts by scope, sensitive first, each with its quoted span and source, and counts every item", () => {
    const { hdb, store } = setup();
    const episode = said(store);
    const plain = proposed(store, episode);
    const health = proposed(store, said(store, "I am allergic to peanuts.", undefined), { statement: "The owner is allergic to peanuts.", quote: "allergic to peanuts", text: "I am allergic to peanuts.", sensitivity: "health" });
    const peerEpisode = said(store, "My accountant is Sam Okafor too.", { principal: "peer:p1", trust: "peer", scope: "peer:p1", audience: ["owner", "peer:p1"] });
    const peerFact = proposed(store, peerEpisode, { scope: "peer:p1", audience: ["owner", "peer:p1"], text: "My accountant is Sam Okafor too." });
    const a = store.addEntity({ kind: "person", name: "Priya Shah", scope: "personal:owner" }, "system:test");
    const b = store.addEntity({ kind: "person", name: "Priya", scope: "personal:owner" }, "system:test");
    const merge = store.addReview("merge_entities", { entityIds: [b, a], scope: "personal:owner" }, "system:test");
    const conflict = store.addReview("conflict", { factIds: [plain, health] }, "system:test");

    const list = reviewList(hdb.db, "owner");
    expect(list.count).toBe(5);
    expect(list.scopes.map((scope) => [scope.scope, scope.facts.map((fact) => fact.id)])).toEqual([["peer:p1", [peerFact]], ["personal:owner", [health, plain]]]);
    const shown = list.scopes[1]!.facts[1]!;
    expect(shown).toMatchObject({ statement: "Sam Okafor is the owner's accountant.", subject: "Sam Okafor", object: "the owner", sensitivity: "normal" });
    expect(shown.sources).toEqual([{ episodeId: episode, at: NOW - 5_000, principal: "owner", span: "My accountant is Sam Okafor" }]);
    expect(list.scopes[0]!.facts[0]).toMatchObject({ peer: "peer:p1", sources: [{ principal: "peer:p1" }] });
    expect(list.merges).toEqual([{ reviewId: merge, scope: "personal:owner", entities: [
      { id: b, kind: "person", name: "Priya", aliases: [], facts: 0 }, { id: a, kind: "person", name: "Priya Shah", aliases: [], facts: 0 }] }]);
    expect(list.conflicts.map((item) => [item.reviewId, item.facts.map((fact) => fact.id)])).toEqual([[conflict, [plain, health]]]);
  });

  it("is the owner's in person: every run is refused, the owner's own lead included", () => {
    const { hdb } = setup();
    for (const audience of [["owner"], ["peer:p1"], ["owner", "peer:p1"]]) {
      expect(() => reviewList(hdb.db, { kind: "run", role: "lead", audience })).toThrow(KnowledgeReviewError);
    }
  });
});

describe("review actions (K-14)", () => {
  it("accept makes the fact active and writes one ledger row", () => {
    const { hdb, store, review } = setup();
    const fact = proposed(store, said(store));
    const before = lastLedger(hdb);
    review.acceptFact(fact);
    expect(status(hdb, fact).status).toBe("active");
    expect(ledgerSince(hdb, before)).toEqual(["fact.status"]);
    expect(() => review.acceptFact(fact)).toThrow(/not waiting for review/);
  });

  it("accept applies a pending supersede: the earlier fact closes then, not before", () => {
    const { hdb, store, review } = setup();
    const episode = said(store);
    const earlier = store.addFact({ subjectEntityId: store.addEntity({ kind: "person", name: "Ana", scope: "personal:owner" }, "system:test"), predicate: "accountant_of",
      object: { literal: "the owner" }, statement: "Ana is the owner's accountant.", scope: "personal:owner", audience: ["owner"], status: "active", confidence: 1, trust: "owner" }, [], "owner");
    const later = proposed(store, episode);
    expect(store.supersede(earlier, later, "system:conflicts")).toBe("pending");
    expect(status(hdb, earlier).status).toBe("active");
    review.acceptFact(later);
    expect(status(hdb, earlier)).toMatchObject({ status: "superseded", superseded_by: later });
  });

  it("reject retracts with never-infer rows, and re-extracting the episode does not propose it again", async () => {
    const { hdb, store, review } = setup();
    const episode = said(store);
    const answer = extractionAnswer([{
      subject: { kind: "person", name: "Sam Okafor" }, predicate: "accountant_of", object: { kind: "principal", name: "owner" },
      statement: "Sam Okafor is the owner's accountant.", quote: { episode: episode, text: "My accountant is Sam Okafor" }, valid_from: null, confidence: 0.9, terms: ["taxes"],
    }]);
    const first = await extractEpisodes({ db: hdb.db, store, call: async () => answer }, { episodeIds: [episode] });
    expect(first.factIds).toHaveLength(1);
    const fact = first.factIds[0]!;
    const before = lastLedger(hdb);
    review.rejectFact(fact);
    expect(status(hdb, fact).status).toBe("retracted");
    const rows = ledgerSince(hdb, before);
    expect(rows[0]).toBe("fact.status");
    // The fact was in use, not yet reviewed (M4): its mark is settled last.
    expect(rows.at(-1)).toBe("review.rejected");
    expect(rows.slice(1, -1).every((action) => action === "never_infer.add")).toBe(true);
    expect(hdb.db.prepare("SELECT 1 FROM never_infer WHERE fingerprint = ? AND scope = 'personal:owner'").get(factFingerprint("Sam Okafor", "accountant_of", "owner"))).toBeTruthy();

    // A new job over the same episode (and another): the same answer adds nothing.
    const other = said(store, "Nothing new today.");
    const again = await extractEpisodes({ db: hdb.db, store, call: async () => answer }, { episodeIds: [episode, other] });
    expect(again.factIds).toEqual([]);
    expect(again.report.rejected.never_infer).toBe(1);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact WHERE status = 'proposed'").get()).toEqual({ n: 0 });
  });

  it("edit makes the owner's wording an active fact with the same sources, superseding the proposal and what it was to replace", () => {
    const { hdb, store, review } = setup();
    const episode = said(store);
    const subject = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
    const earlier = store.addFact({ subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: "Ana is the owner's accountant.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 1, trust: "owner" }, [], "owner");
    const fact = proposed(store, episode, { subject });
    store.supersede(earlier, fact, "system:conflicts");
    const before = lastLedger(hdb);
    const owned = review.editFact(fact, { statement: "Sam Okafor has done the owner's taxes since 2024." });
    expect(hdb.db.prepare("SELECT statement, status, trust FROM fact WHERE id = ?").get(owned)).toEqual({ statement: "Sam Okafor has done the owner's taxes since 2024.", status: "active", trust: "owner" });
    expect(hdb.db.prepare("SELECT episode_id FROM fact_source WHERE fact_id = ?").all(owned)).toEqual([{ episode_id: episode }]);
    expect(status(hdb, fact)).toMatchObject({ status: "superseded", superseded_by: owned });
    expect(status(hdb, earlier)).toMatchObject({ status: "superseded", superseded_by: owned });
    expect(ledgerSince(hdb, before)).toEqual(["fact.add", "fact.status", "fact.status"]);
  });

  it("pins nothing before acceptance", () => {
    const { hdb, store, review } = setup();
    const fact = proposed(store, said(store));
    expect(() => store.setPinned(fact, true, "owner")).toThrow(/only an accepted/);
    expect(() => store.addFact({ subjectEntityId: store.addEntity({ kind: "topic", name: "x", scope: "personal:owner" }, "system:test"), predicate: "p",
      object: { literal: "y" }, statement: "x is y.", scope: "personal:owner", audience: ["owner"], confidence: 1, trust: "owner", pinned: true }, [], "owner")).toThrow(KnowledgeStoreError);
    review.acceptFact(fact);
    store.setPinned(fact, true, "owner");
    expect(status(hdb, fact).pinned).toBe(1);
  });

  it("a merge makes two entities one node for search, and is reversible", () => {
    const { hdb, store, review } = setup();
    const full = store.addEntity({ kind: "person", name: "Priya Shah", scope: "personal:owner" }, "system:test");
    const short = store.addEntity({ kind: "person", name: "Pree", scope: "personal:owner" }, "system:test");
    const fact = store.addFact({ subjectEntityId: short, predicate: "works_at", object: { literal: "Acme" }, statement: "Pree runs payroll at Acme.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 1, trust: "owner" }, [], "owner");
    const item = store.addReview("merge_entities", { entityIds: [short, full], scope: "personal:owner" }, "system:test");
    const named = () => retrieve(hdb.db, { kind: "session", id: "s", role: "lead", audience: ["owner"], asOf: NOW }, "Priya Shah", "tool", { maxFacts: 8, maxTokens: 1000 }, { now: () => NOW });

    expect(named().candidates.entity).not.toContain(fact);
    expect(() => review.acceptMerge(item, 999)).toThrow(/not one of this item's/);
    review.acceptMerge(item, full);
    expect(hdb.db.prepare("SELECT merged_into FROM entity WHERE id = ?").get(short)).toEqual({ merged_into: full });
    expect(named().candidates.entity).toContain(fact);
    expect(reviewList(hdb.db, "owner").merges).toEqual([]);

    store.unmergeEntity(short, "owner");
    expect(named().candidates.entity).not.toContain(fact);
    const ledger = (hdb.db.prepare("SELECT action FROM knowledge_ledger WHERE action LIKE 'entity.%merge' OR action LIKE 'review.%'").all() as { action: string }[]).map((row) => row.action);
    expect(ledger).toEqual(["review.add", "entity.merge", "review.accepted", "entity.unmerge"]);
  });

  it("never merges entities across scopes, and rejecting a merge leaves them apart", () => {
    const { hdb, store, review } = setup();
    const mine = store.addEntity({ kind: "person", name: "Sam", scope: "personal:owner" }, "system:test");
    const theirs = store.addEntity({ kind: "person", name: "Sam", scope: "peer:p1" }, "system:test");
    expect(() => store.mergeEntities([theirs], mine, "owner")).toThrow(/different scopes/);
    const other = store.addEntity({ kind: "person", name: "Sam O", scope: "personal:owner" }, "system:test");
    const item = store.addReview("merge_entities", { entityIds: [other, mine], scope: "personal:owner" }, "system:test");
    review.rejectItem(item);
    expect(hdb.db.prepare("SELECT merged_into FROM entity WHERE id = ?").get(other)).toEqual({ merged_into: null });
    expect(() => review.rejectItem(item)).toThrow(/already rejected/);
  });

  it("settles a conflict by keeping the newer, the older, or both", () => {
    const { hdb, store, review } = setup();
    const make = (statement: string, status: "active" | "proposed") => store.addFact({ subjectEntityId: store.addEntity({ kind: "person", name: statement.split(" ")[0]!, scope: "personal:owner" }, "system:test"),
      predicate: "lives_in", object: { literal: statement }, statement, scope: "personal:owner", audience: ["owner"], status, confidence: 0.8, trust: "owner" }, [], "owner");

    const [old1, new1] = [make("Leeds is home.", "active"), make("York is home.", "proposed")];
    review.resolveConflict(store.addReview("conflict", { factIds: [old1, new1] }, "system:test"), new1);
    expect(status(hdb, new1).status).toBe("active");
    expect(status(hdb, old1)).toMatchObject({ status: "superseded", superseded_by: new1 });

    const [old2, new2] = [make("Paris is work.", "active"), make("Lyon is work.", "proposed")];
    review.resolveConflict(store.addReview("conflict", { factIds: [old2, new2] }, "system:test"), old2);
    expect(status(hdb, old2).status).toBe("active");
    expect(status(hdb, new2).status).toBe("retracted");

    const [old3, new3] = [make("Tea is liked.", "active"), make("Coffee is liked.", "proposed")];
    review.resolveConflict(store.addReview("conflict", { factIds: [old3, new3] }, "system:test"), "both");
    expect([status(hdb, old3).status, status(hdb, new3).status]).toEqual(["active", "active"]);
    expect(reviewList(hdb.db, "owner").conflicts).toEqual([]);
  });
});

describe("facts in use before review (memory eval fix M4)", () => {
  /** A fact as extraction now leaves it: active, with an open accept_fact item. */
  function inUse(store: KnowledgeStore, episodeId: number, options: { statement?: string; quote?: string; subject?: number } = {}) {
    const quote = options.quote ?? "My accountant is Sam Okafor";
    const subject = options.subject ?? store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
    const id = store.addFact({
      subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: options.statement ?? "Sam Okafor is the owner's accountant.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.8, trust: "owner",
    }, [{ episodeId, quotedSpan: quote, start: TEXT.indexOf(quote), end: TEXT.indexOf(quote) + quote.length }], "system:extract");
    store.addReview("accept_fact", { factIds: [id] }, "system:extract");
    return id;
  }
  const openItems = (hdb: Hdb) => hdb.db.prepare("SELECT kind, status FROM memory_review ORDER BY id").all();

  it("lists a fact in use as active and counts it until the owner reviews it; one that left use no longer counts", () => {
    const { hdb, store } = setup();
    const episode = said(store);
    const fact = inUse(store, episode);
    const pending = proposed(store, episode, { subject: store.addEntity({ kind: "person", name: "Lena Vos", scope: "personal:owner" }, "system:test"), sensitivity: "health" });
    const list = reviewList(hdb.db, "owner");
    expect(list.count).toBe(2);
    expect(list.scopes[0]!.facts.map((entry) => [entry.id, entry.status])).toEqual([[pending, "proposed"], [fact, "active"]]);
    // A later fact replaced it before the owner looked: nothing left to review.
    store.setStatus(fact, "superseded", "owner", { supersededBy: pending });
    expect(reviewList(hdb.db, "owner").count).toBe(1);
  });

  it("tells what waits on the owner (proposed facts, merges, conflicts, decided or not) from what is only not yet reviewed", () => {
    const { hdb, store } = setup();
    const episode = said(store);
    const fact = inUse(store, episode);
    expect(reviewCounts(hdb.db)).toEqual({ waiting: 0, unreviewed: 1 });
    const health = proposed(store, episode, { subject: store.addEntity({ kind: "person", name: "Lena Vos", scope: "personal:owner" }, "system:test"), sensitivity: "health" });
    store.addReview("conflict", { factIds: [fact, health], decided: "supersede" }, "system:test");
    const a = store.addEntity({ kind: "person", name: "Priya Shah", scope: "personal:owner" }, "system:test");
    const b = store.addEntity({ kind: "person", name: "Priya", scope: "personal:owner" }, "system:test");
    store.addReview("merge_entities", { entityIds: [b, a], scope: "personal:owner" }, "system:test");
    expect(reviewCounts(hdb.db)).toEqual({ waiting: 3, unreviewed: 1 });
    expect(reviewList(hdb.db, "owner").count).toBe(4);
  });

  it("accept marks it reviewed and leaves it in use", () => {
    const { hdb, store, review } = setup();
    const fact = inUse(store, said(store));
    review.acceptFact(fact);
    expect(status(hdb, fact).status).toBe("active");
    expect(openItems(hdb)).toEqual([{ kind: "accept_fact", status: "accepted" }]);
    expect(reviewList(hdb.db, "owner").count).toBe(0);
    expect(() => review.acceptFact(fact)).toThrow(/not waiting for review/);
  });

  it("reject retracts it for good and gives back the fact it had replaced", () => {
    const { hdb, store, review } = setup();
    const episode = said(store);
    const subject = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
    const earlier = store.addFact({ subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: "Ana is the owner's accountant.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 1, trust: "owner" }, [], "owner");
    const fact = inUse(store, episode, { subject });
    expect(store.supersede(earlier, fact, "system:conflicts")).toBe("superseded");
    review.rejectFact(fact);
    expect(status(hdb, fact).status).toBe("retracted");
    expect(status(hdb, earlier)).toEqual({ status: "active", superseded_by: null, valid_to: null, pinned: 0 });
    expect(openItems(hdb)).toEqual([{ kind: "accept_fact", status: "rejected" }]);
    const served = retrieve(hdb.db, { kind: "session", id: "s", role: "lead", audience: ["owner"], asOf: NOW }, "Who is my accountant?", "tool", { maxFacts: 8, maxTokens: 1000 }, { now: () => NOW }).served;
    expect(served).toEqual([`f:${earlier}`]);
  });

  it("edit puts the owner's wording in its place, replacing what it had replaced", () => {
    const { hdb, store, review } = setup();
    const episode = said(store);
    const subject = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
    const earlier = store.addFact({ subjectEntityId: subject, predicate: "accountant_of", object: { literal: "the owner" }, statement: "Ana is the owner's accountant.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 1, trust: "owner" }, [], "owner");
    const fact = inUse(store, episode, { subject });
    store.supersede(earlier, fact, "system:conflicts");
    const owned = review.editFact(fact, { statement: "Sam Okafor does the owner's taxes and books." });
    expect(status(hdb, fact)).toMatchObject({ status: "superseded", superseded_by: owned });
    expect(status(hdb, earlier)).toMatchObject({ status: "superseded", superseded_by: owned });
    expect(status(hdb, owned).status).toBe("active");
    expect(openItems(hdb)).toEqual([{ kind: "accept_fact", status: "accepted" }]);
  });
});
