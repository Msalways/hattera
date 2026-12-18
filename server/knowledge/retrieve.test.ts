// K-07: retrieve() and knowledgeGet() on the keyword path. Every test opens
// hattera.db in its own temporary data folder and inserts synthetic facts
// through the store, the only writer.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createKnowledgeStore, type KnowledgeStore, type NewFact } from "./store.ts";
import { knowledgeGet, retrieve, RetrievalError, type RetrievalRun } from "./retrieve.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 15);
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): { hdb: Hdb; store: KnowledgeStore; k: ReturnType<typeof helpers> } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-retrieve-")), appVersion: "9.9.9", now: () => new Date(1_000) });
  opened.push(hdb);
  const store = createKnowledgeStore(hdb.db, { now: () => NOW - 10 * DAY });
  return { hdb, store, k: helpers(store) };
}

function helpers(store: KnowledgeStore) {
  const entity = (name: string, scope = "personal:owner", aliases: string[] = []) =>
    store.addEntity({ kind: "person", name, scope, aliases: aliases.map((alias) => ({ alias, source: "test" })) }, "system:test");
  const fact = (subject: number, statement: string, extra: Partial<NewFact> & { objectEntity?: number } = {}) => {
    const { objectEntity, ...rest } = extra;
    return store.addFact({
      subjectEntityId: subject, predicate: "related_to", object: objectEntity === undefined ? { literal: "x" } : { entityId: objectEntity },
      statement, scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", ...rest,
    }, [], "owner");
  };
  return { entity, fact };
}

const OWNER_RUN: RetrievalRun = { kind: "session", id: "s-1", role: "lead", audience: ["owner"], asOf: NOW };
/** A peer reads nothing of the owner's by default (0078): the owner shares
 * their projects with peers through the lead's recipe. */
const shareProjectsWithPeers = (hdb: Hdb) => hdb.db.prepare(
  "INSERT INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source) VALUES ('lead', 'peer', 'project:*', 'searchable', 'owner')").run();
const BUDGET = { maxFacts: 8, maxTokens: 1000 };
const receipt = (hdb: Hdb, id: number) => hdb.db.prepare("SELECT * FROM retrieval_receipt WHERE id = ?").get(id) as {
  subject_kind: string; subject_id: string; moment: string; query_hash: string; lists_json: string; served_json: string; decisions_json: string; tokens: number;
};

describe("retrieve() on the keyword path (K-07)", () => {
  it("finds a fact through an enrichment term when the query shares no word with the statement", () => {
    const { hdb, k } = open();
    const sam = k.entity("Sam Okafor");
    const target = k.fact(sam, "Sam Okafor is the owner's accountant.", { terms: { extractorVersion: "x1", terms: ["taxes", "bookkeeper", "tax return"] } });
    k.fact(k.entity("Rita Lane"), "Rita Lane walks the owner's dog on Tuesdays.");

    const slice = retrieve(hdb.db, OWNER_RUN, "who does my taxes?", "tool", BUDGET, { now: () => NOW });
    expect(slice.abstained).toBe(false);
    expect(slice.served).toEqual([`f:${target}`]);
    expect(slice.text).toContain("Sam Okafor is the owner's accountant.");
    expect(slice.text).not.toMatch(/bookkeeper|tax return/);
    expect(slice.candidates.fts).toEqual([target]);
    expect(slice.lines[0]).toBe(`[f:${target}] 2026-12-05 personal:owner: Sam Okafor is the owner's accountant.`);
  });

  it("walks to a fact two hops from a named entity, and not three", () => {
    const { hdb, k } = open();
    const [alpha, bravo, charlie, delta, echo] = ["Alpha Quill", "Bravo Stone", "Charlie Moss", "Delta Reed", "Echo Vance"].map((name) => k.entity(name));
    const one = k.fact(alpha!, "Alpha Quill mentors Bravo Stone.", { objectEntity: bravo });
    const two = k.fact(bravo!, "Bravo Stone shares an office with Charlie Moss.", { objectEntity: charlie });
    const three = k.fact(charlie!, "Charlie Moss plays chess with Delta Reed.", { objectEntity: delta });
    const four = k.fact(delta!, "Delta Reed is married to Echo Vance.", { objectEntity: echo });

    const slice = retrieve(hdb.db, OWNER_RUN, "Tell me about Alpha Quill", "tool", BUDGET, { now: () => NOW });
    expect(slice.candidates.entity).toEqual([one]);
    expect(slice.candidates.walk).toEqual([two]);
    expect([...slice.candidates.fts, ...slice.candidates.entity, ...slice.candidates.walk]).not.toContain(three);
    expect([...slice.candidates.fts, ...slice.candidates.entity, ...slice.candidates.walk]).not.toContain(four);

    const oneHop = retrieve(hdb.db, OWNER_RUN, "Tell me about Alpha Quill", "tool", BUDGET, { now: () => NOW, hops: 1 });
    expect(oneHop.candidates.walk).toEqual([]);
  });

  it("never uses a hidden fact as a bridge in the walk", () => {
    const { hdb, k } = open();
    const alpha = k.entity("Alpha Quill", "project:p1");
    const bravo = k.entity("Bravo Stone", "project:p1");
    const charlie = k.entity("Charlie Moss", "project:p1");
    k.fact(alpha, "Alpha Quill met Bravo Stone privately.", { objectEntity: bravo, scope: "project:p1", audience: ["owner"] });
    const shared = k.fact(bravo, "Bravo Stone reviews Charlie Moss's designs.", { objectEntity: charlie, scope: "project:p1", audience: ["owner", "peer:p1"] });
    const peer: RetrievalRun = { kind: "run", id: "r-9", role: "lead", audience: ["owner", "peer:p1"], asOf: NOW };

    const slice = retrieve(hdb.db, peer, "Alpha Quill", "tool", BUDGET, { now: () => NOW });
    expect(slice.candidates.entity).toEqual([]);
    expect(slice.candidates.walk).toEqual([]);
    expect(slice.served).not.toContain(`f:${shared}`);
    expect(slice.abstained).toBe(true);
  });

  it("filters the audience inside the query: 10,000 hidden facts and 3 visible give the 3, and the receipt names only them", () => {
    const { hdb, store, k } = open();
    const subject = k.entity("Harbor Project", "project:harbor");
    hdb.db.exec("BEGIN");
    for (let index = 0; index < 10_000; index += 1) {
      k.fact(subject, `Harbor deadline note ${index} for the owner alone.`, { scope: "project:harbor", audience: ["owner"] });
    }
    const visible = [0, 1, 2].map((index) => k.fact(subject, `Harbor deadline shared note ${index}.`, { scope: "project:harbor", audience: ["owner", "peer:p1"] }));
    hdb.db.exec("COMMIT");
    expect(store.counts().totals.facts.active).toBe(10_003);
    shareProjectsWithPeers(hdb);

    const run: RetrievalRun = { kind: "run", id: "r-1", role: "lead", audience: ["owner", "peer:p1"], asOf: NOW };
    const slice = retrieve(hdb.db, run, "harbor deadline", "tool", { maxFacts: 10, maxTokens: 2000 }, { now: () => NOW });
    expect([...slice.served].sort()).toEqual(visible.map((id) => `f:${id}`).sort());
    expect(slice.overflow).toEqual([]);
    for (const list of Object.values(slice.candidates)) for (const id of list) expect(visible).toContain(id);

    const row = receipt(hdb, slice.receiptId);
    const ids = new Set<number>();
    const lists = JSON.parse(row.lists_json) as Record<string, [number | string, number][]>;
    for (const [name, entries] of Object.entries(lists)) {
      for (const [id] of entries) ids.add(name === "fused" ? Number(String(id).replace(/^f:/, "")) : Number(id));
    }
    expect([...ids].sort((a, b) => a - b)).toEqual(visible);
    expect(JSON.parse(row.served_json).sort()).toEqual(visible.map((id) => `f:${id}`).sort());
  });

  it("gives byte-identical output for the same inputs", () => {
    const build = () => {
      const { hdb, k } = open();
      const sam = k.entity("Sam Okafor", "personal:owner", ["Sam O"]);
      const kim = k.entity("Kim Ito");
      k.fact(sam, "Sam Okafor is the owner's accountant.", { terms: { extractorVersion: "x1", terms: ["taxes"] } });
      k.fact(sam, "Sam Okafor works with Kim Ito on the owner's tax return.", { objectEntity: kim });
      k.fact(kim, "Kim Ito files the owner's tax paperwork every April.");
      k.fact(kim, "Kim Ito prefers email to phone calls.");
      return hdb;
    };
    const first = build();
    const second = build();
    const query = "Sam Okafor and the taxes";
    const a = retrieve(first.db, OWNER_RUN, query, "tool", BUDGET, { now: () => NOW });
    const b = retrieve(first.db, OWNER_RUN, query, "tool", BUDGET, { now: () => NOW + 1 });
    const c = retrieve(second.db, OWNER_RUN, query, "tool", BUDGET, { now: () => NOW + 2 });
    expect(b.text).toBe(a.text);
    expect(c.text).toBe(a.text);
    expect(receipt(first, b.receiptId).lists_json).toBe(receipt(first, a.receiptId).lists_json);
    expect(receipt(second, c.receiptId).decisions_json).toBe(receipt(first, a.receiptId).decisions_json);
  });

  it("abstains with one line when the best match is weak, and records it", () => {
    const { hdb, k } = open();
    k.fact(k.entity("Rita Lane"), "Rita Lane walks the owner's dog on Tuesdays.");

    const weak = retrieve(hdb.db, OWNER_RUN, "quarterly revenue forecast spreadsheet Tuesdays", "tool", BUDGET, { now: () => NOW });
    expect(weak.abstained).toBe(true);
    expect(weak.served).toEqual([]);
    expect(weak.lines).toHaveLength(1);
    // The lead's recipe for the owner (role_knowledge_scopes, K-09), sorted;
    // a session searches its own notes too (run:<session id>, K-13).
    expect(weak.text).toBe("no relevant memory in legacy:*, peer:*, personal:owner, project:*, run:s-1, work_prefs:owner");
    expect(JSON.parse(receipt(hdb, weak.receiptId).decisions_json)).toMatchObject({ abstain: true, bestEvidence: 0.2 });

    const none = retrieve(hdb.db, OWNER_RUN, "the and of", "tool", BUDGET, { now: () => NOW });
    expect(none.abstained).toBe(true);
    expect(JSON.parse(receipt(hdb, none.receiptId).decisions_json)).toMatchObject({ gate: "no_terms", abstain: true });
  });

  it("marks overflow in the slice and the receipt, round-robin across entities", () => {
    const { hdb, k } = open();
    const sam = k.entity("Sam Okafor");
    const kim = k.entity("Kim Ito");
    const samFacts = [0, 1, 2, 3].map((index) => k.fact(sam, `Sam Okafor handles invoice batch ${index}.`));
    const kimFacts = [0, 1].map((index) => k.fact(kim, `Kim Ito checks invoice batch ${index}.`));

    const slice = retrieve(hdb.db, OWNER_RUN, "invoice batch", "tool", { maxFacts: 3, maxTokens: 1000 }, { now: () => NOW });
    expect(slice.served).toHaveLength(3);
    const samServed = slice.served.filter((ref) => samFacts.map((id) => `f:${id}`).includes(ref));
    const kimServed = slice.served.filter((ref) => kimFacts.map((id) => `f:${id}`).includes(ref));
    expect(samServed.length).toBeGreaterThanOrEqual(1);
    expect(kimServed.length).toBeGreaterThanOrEqual(1);
    expect(slice.overflow).toHaveLength(3);
    const pointers = slice.lines.filter((line) => line.startsWith("[more]"));
    expect(pointers.join("\n")).toMatch(new RegExp(`more facts? about (Sam Okafor|Kim Ito): knowledge_get ent:(${sam}|${kim})`));
    const decisions = JSON.parse(receipt(hdb, slice.receiptId).decisions_json) as { overflow: string[] };
    expect(decisions.overflow).toEqual(slice.overflow);
    expect(slice.tokens).toBeLessThanOrEqual(1000);
  });

  it("serves a successor with what it replaced, and never the superseded fact", () => {
    const { hdb, store, k } = open();
    const owner = k.entity("Owner Person");
    const old = store.addFact({
      subjectEntityId: owner, predicate: "lives_in", object: { literal: "Lisbon" }, statement: "The owner lives in Lisbon.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", validFrom: NOW - 400 * DAY,
    }, [], "owner");
    const next = store.addFact({
      subjectEntityId: owner, predicate: "lives_in", object: { literal: "Porto" }, statement: "The owner lives in Porto.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", validFrom: NOW - 5 * DAY,
      terms: { extractorVersion: "x1", terms: ["home", "city", "lives"] },
    }, [], "owner");
    store.setStatus(old, "superseded", "owner", { supersededBy: next, validTo: NOW - 5 * DAY });

    const slice = retrieve(hdb.db, OWNER_RUN, "which city is home", "tool", BUDGET, { now: () => NOW });
    expect(slice.served).toEqual([`f:${next}`]);
    expect(slice.text).not.toContain(`f:${old}]`);
    expect(slice.lines[0]).toBe(`[f:${next}] 2026-12-10 personal:owner: The owner lives in Porto. (was: Lisbon until 2026-12-10)`);
  });

  it("serves proposed facts, marked unconfirmed, only to an audience of exactly the owner", () => {
    const { hdb, k } = open();
    const subject = k.entity("Harbor Project", "project:harbor");
    const proposed = k.fact(subject, "Harbor launch slips to March.", { scope: "project:harbor", audience: ["owner", "peer:p1"], status: "proposed", trust: "bot" });

    const owner = retrieve(hdb.db, OWNER_RUN, "harbor launch", "tool", BUDGET, { now: () => NOW });
    expect(owner.served).toEqual([`f:${proposed}`]);
    expect(owner.lines[0]).toMatch(/Harbor launch slips to March\. \(unconfirmed\)$/);

    const peer = retrieve(hdb.db, { kind: "run", id: "r-2", role: "lead", audience: ["owner", "peer:p1"], asOf: NOW }, "harbor launch", "tool", BUDGET, { now: () => NOW });
    expect(peer.abstained).toBe(true);
    expect(peer.candidates.fts).toEqual([]);
  });

  it("does not serve a fact outside its validity at the run's time", () => {
    const { hdb, k } = open();
    const subject = k.entity("Harbor Project", "project:harbor");
    const future = k.fact(subject, "Harbor freeze starts next quarter.", { scope: "project:harbor", validFrom: NOW + 30 * DAY });
    expect(retrieve(hdb.db, OWNER_RUN, "harbor freeze", "tool", BUDGET, { now: () => NOW }).served).toEqual([]);
    expect(retrieve(hdb.db, { ...OWNER_RUN, asOf: NOW + 31 * DAY }, "harbor freeze", "tool", BUDGET, { now: () => NOW }).served).toEqual([`f:${future}`]);
  });

  it("searches legacy episodes as a third list for an owner 1:1 run only, marked as old notes", () => {
    const { hdb, store } = open();
    const note = store.addEpisode({ kind: "import", principal: "owner", trust: "owner", scope: "legacy:bot-1", occurredAt: Date.UTC(2026, 9, 1), text: "Owner keeps the boat at Pier 7 marina.", audience: ["owner"] }, "system:import");

    const owner = retrieve(hdb.db, OWNER_RUN, "where is the boat moored marina", "tool", BUDGET, { now: () => NOW });
    expect(owner.candidates.legacy).toEqual([note]);
    expect(owner.lines[0]).toBe(`[ep:${note}] 2026-10-01 (old note) Owner keeps the boat at Pier 7 marina.`);

    const peer = retrieve(hdb.db, { kind: "run", id: "r-3", role: "lead", audience: ["owner", "peer:p1"], asOf: NOW }, "where is the boat moored marina", "tool", BUDGET, { now: () => NOW });
    expect(peer.candidates.legacy).toEqual([]);
    expect(peer.abstained).toBe(true);
  });

  it("resolves entity merges when facts are read", () => {
    const { hdb, k } = open();
    const sam = k.entity("Sam Okafor");
    const samo = k.entity("Samuel O.");
    const fact = k.fact(sam, "Sam Okafor is the owner's accountant.");
    hdb.db.prepare("UPDATE entity SET merged_into = ? WHERE id = ?").run(sam, samo);
    const slice = retrieve(hdb.db, OWNER_RUN, "Samuel O.", "tool", BUDGET, { now: () => NOW });
    expect(slice.candidates.entity).toEqual([fact]);
    expect(slice.served).toEqual([`f:${fact}`]);
  });

  it("marks a conflict only when the other fact is visible too", () => {
    const { hdb, k } = open();
    const subject = k.entity("Harbor Project", "project:harbor");
    const a = k.fact(subject, "Harbor launch is in March.", { scope: "project:harbor", audience: ["owner", "peer:p1"] });
    const b = k.fact(subject, "Harbor launch is in April.", { scope: "project:harbor", audience: ["owner", "peer:p1"] });
    const hidden = k.fact(subject, "Harbor launch is in May.", { scope: "project:harbor", audience: ["owner"] });
    hdb.db.prepare("INSERT INTO memory_review (kind, payload_json, created_at) VALUES ('conflict', ?, 1)").run(JSON.stringify({ factIds: [a, b] }));
    hdb.db.prepare("INSERT INTO memory_review (kind, payload_json, created_at) VALUES ('conflict', ?, 1)").run(JSON.stringify({ factIds: [a, hidden] }));
    const peer: RetrievalRun = { kind: "run", id: "r-4", role: "lead", audience: ["owner", "peer:p1"], asOf: NOW };
    shareProjectsWithPeers(hdb);
    const slice = retrieve(hdb.db, peer, "harbor launch", "tool", BUDGET, { now: () => NOW });
    expect(slice.lines.filter((line) => line.includes("(conflict)"))).toHaveLength(2);
    // The older of the visible pair is possibly outdated; the newer is not.
    expect(slice.lines.find((line) => line.includes("in March"))).toMatch(/\(conflict\) \(possibly outdated\)$/);
    expect(slice.lines.find((line) => line.includes("in April"))).toMatch(/\(conflict\)$/);

    hdb.db.exec("DELETE FROM memory_review WHERE id = 1");
    const onlyHidden = retrieve(hdb.db, peer, "harbor launch", "tool", BUDGET, { now: () => NOW });
    expect(onlyHidden.text).not.toContain("(conflict)");
    expect(onlyHidden.text).not.toContain("(possibly outdated)");
  });

  it("keeps the query text out of the receipt and records the run and moment", () => {
    const { hdb, k } = open();
    k.fact(k.entity("Sam Okafor"), "Sam Okafor is the owner's accountant.");
    const slice = retrieve(hdb.db, { kind: "run", id: "run-7", role: "lead", audience: ["owner"], asOf: NOW }, "secretword accountant", "envelope", BUDGET, { now: () => NOW });
    const row = receipt(hdb, slice.receiptId);
    expect(row).toMatchObject({ subject_kind: "run", subject_id: "run-7", moment: "envelope", tokens: slice.tokens });
    expect(row.query_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toMatch(/secretword|accountant/);
    expect(() => hdb.db.exec("DELETE FROM retrieval_receipt")).toThrow(/append-only/);
  });

  it("refuses a run with no audience", () => {
    const { hdb } = open();
    expect(() => retrieve(hdb.db, { ...OWNER_RUN, audience: [] }, "anything", "tool", BUDGET)).toThrow(RetrievalError);
    expect(() => retrieve(hdb.db, { ...OWNER_RUN, audience: [""] }, "anything", "tool", BUDGET)).toThrow(RetrievalError);
  });
});

describe("knowledgeGet() (K-07)", () => {
  it("returns a fact with its quoted sources, and 'not found' alike for a hidden or missing id", () => {
    const { hdb, store, k } = open();
    const text = "My accountant is Sam Okafor and he does my taxes.";
    const episode = store.addEpisode({ kind: "message", principal: "owner", trust: "owner", scope: "personal:owner", occurredAt: Date.UTC(2026, 10, 2), text, audience: ["owner"] }, "system:test");
    const sam = k.entity("Sam Okafor");
    const span = "My accountant is Sam Okafor";
    const fact = store.addFact({
      subjectEntityId: sam, predicate: "accountant_of", object: { literal: "owner" }, statement: "Sam Okafor is the owner's accountant.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
    }, [{ episodeId: episode, quotedSpan: span, start: 0, end: span.length }], "system:test");

    const got = knowledgeGet(hdb.db, OWNER_RUN, `f:${fact}`, BUDGET, { now: () => NOW });
    expect(got.found).toBe(true);
    expect(got.lines).toEqual([
      `[f:${fact}] 2026-12-05 personal:owner: Sam Okafor is the owner's accountant.`,
      `  source ep:${episode} 2026-11-02: "My accountant is Sam Okafor"`,
    ]);

    const peer: RetrievalRun = { kind: "run", id: "r-5", role: "lead", audience: ["peer:p1"], asOf: NOW };
    const hidden = knowledgeGet(hdb.db, peer, `f:${fact}`, BUDGET, { now: () => NOW });
    const missing = knowledgeGet(hdb.db, peer, "f:999999", BUDGET, { now: () => NOW });
    expect(hidden.found).toBe(false);
    expect(hidden.text).toBe(`not found: f:${fact}`);
    expect(missing.text).toBe("not found: f:999999");
    expect(knowledgeGet(hdb.db, peer, `ep:${episode}`, BUDGET, { now: () => NOW }).found).toBe(false);
    expect(knowledgeGet(hdb.db, peer, `ent:${sam}`, BUDGET, { now: () => NOW }).found).toBe(false);
    expect(receipt(hdb, hidden.receiptId).lists_json).toBe("{}");
  });

  it("lists an entity's visible facts under the budget with an overflow pointer", () => {
    const { hdb, k } = open();
    const sam = k.entity("Sam Okafor");
    const ids = [0, 1, 2].map((index) => k.fact(sam, `Sam Okafor handles invoice batch ${index}.`));
    const got = knowledgeGet(hdb.db, OWNER_RUN, `ent:${sam}`, { maxFacts: 2, maxTokens: 1000 }, { now: () => NOW });
    expect(got.served).toEqual([`f:${ids[0]}`, `f:${ids[1]}`]);
    expect(got.overflow).toEqual([`f:${ids[2]}`]);
    expect(got.lines.at(-1)).toBe(`[more] 1 more fact about Sam Okafor: knowledge_get ent:${sam}`);
  });
});
