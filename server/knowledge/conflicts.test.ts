// K-06 done check: the KS2 golden sequences (change, coexistence,
// future-dated, a late import of an older fact, unsure), through the real
// extraction (K-05) with a scripted model, over a real hattera.db. Each
// sequence says which fact holds at each "as of" date, and counts the
// model calls: at most two per job.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { extractionAnswer, type ScriptedFact } from "../testing/extraction-answer.ts";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { extractEpisodes } from "./extract.ts";
import { KnowledgeNoModelError } from "./extract-route.ts";
import { indexItem } from "./pinned.ts";
import { pinnedFacts, retrieve, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeReview, reviewList } from "./review.ts";
import { createKnowledgeStore, type KnowledgeStore, type NewEpisode } from "./store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const day = (text: string) => { const [y, m, d] = text.split("-").map(Number) as [number, number, number]; return new Date(y, m - 1, d).getTime(); };
const NOW = day("2026-12-15");

function setup() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-conflicts-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, store: createKnowledgeStore(hdb.db, { now: () => NOW }) };
}

/** A model that answers in turn, counting its calls. */
function model(...answers: unknown[]) {
  const prompts: string[] = [];
  return { prompts, call: async (prompt: string) => {
    prompts.push(prompt);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    const facts = (next as { facts?: ScriptedFact[] }).facts;
    return facts ? extractionAnswer(facts) : JSON.stringify(next);
  } };
}

interface Said {
  predicate: string; object: string; statement: string; quote: string; validFrom: string | null; kind?: NewEpisode["kind"]; saidOn: string;
  /** A sensitive fact waits for the owner's review (M4): proposed, not in use. */
  sensitivity?: "personal";
}

/** One job: an owner episode, the scripted extraction of one fact about the
 * owner, and the conflict decision when one is asked. */
async function learn(hdb: Hdb, store: KnowledgeStore, said: Said, decision?: string | Error) {
  const text = `${said.quote}.`;
  const episode = store.addEpisode({ kind: said.kind ?? "message", principal: "owner", trust: "owner", scope: "personal:owner", audience: ["owner"], occurredAt: day(said.saidOn), text }, "system:test");
  const answers: unknown[] = [{ facts: [{
    subject: { kind: "principal", name: "owner" }, predicate: said.predicate, object: { literal: said.object }, statement: said.statement,
    quote: { episode, text: said.quote }, valid_from: said.validFrom, confidence: 0.9, terms: ["home"], ...(said.sensitivity ? { sensitivity: said.sensitivity } : {}),
  }] }];
  if (decision !== undefined) answers.push(decision instanceof Error ? decision : { decisions: [{ pair: 1, decision }] });
  const scripted = model(...answers);
  const result = await extractEpisodes({ db: hdb.db, store, call: scripted.call, now: () => NOW }, { episodeIds: [episode] });
  return { ...result, calls: scripted.prompts.length, prompts: scripted.prompts, episode };
}

/** What held at `at`: the facts whose validity covers it (the world's view). */
const heldAt = (hdb: Hdb, predicate: string, at: string) => (hdb.db.prepare(`SELECT object_literal AS value FROM fact
  WHERE predicate = ? AND status IN ('active', 'proposed', 'superseded') AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to > ?) ORDER BY id`)
  .all(predicate, day(at), day(at)) as { value: string }[]).map((row) => row.value);

/** The owner accepts a fact (K-14 does this through review). */
const accept = (store: KnowledgeStore, id: number) => store.setStatus(id, "active", "owner");

describe("change over time: the KS2 golden sequences (K-06)", () => {
  it("a change: Leeds, then York from March; the old fact is superseded, never deleted", async () => {
    const { hdb, store } = setup();
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    expect(leeds.calls).toBe(1);
    accept(store, leeds.factIds[0]!);
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02" }, "supersede");
    expect(york.calls).toBe(2);
    expect(york.prompts[1]).toContain("\"held\":{\"statement\":\"The owner lives in Leeds.\"");
    // M4: York is in use at once, so Leeds is closed now, where York starts.
    expect(york.report.conflicts).toEqual({ pairs: 1, superseded: 1, scheduled: 0, pending: 0, coexist: 0, reviews: 0 });
    expect(heldAt(hdb, "lives_in", "2026-02-01")).toEqual(["Leeds"]);
    expect(heldAt(hdb, "lives_in", "2026-04-01")).toEqual(["York"]);
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(leeds.factIds[0]!))
      .toEqual({ status: "superseded", superseded_by: york.factIds[0], valid_to: day("2026-03-01") });
  });

  it("coexistence: both hold, nothing is closed", async () => {
    const { hdb, store } = setup();
    const first = await learn(hdb, store, { predicate: "works_at", object: "Acme", statement: "The owner works at Acme.", quote: "I work at Acme", validFrom: "2026-01-01", saidOn: "2026-01-02" });
    accept(store, first.factIds[0]!);
    await learn(hdb, store, { predicate: "works_at", object: "Globex", statement: "The owner also works at Globex.", quote: "I also work at Globex on Fridays", validFrom: "2026-02-01", saidOn: "2026-02-02" }, "coexist");
    expect(heldAt(hdb, "works_at", "2026-03-01")).toEqual(["Acme", "Globex"]);
  });

  it("future-dated: the new fact is not current until its date, and the old one holds until then", async () => {
    const { hdb, store } = setup();
    const acme = await learn(hdb, store, { predicate: "works_at", object: "Acme", statement: "The owner works at Acme.", quote: "I work at Acme", validFrom: "2025-01-01", saidOn: "2025-01-02" });
    accept(store, acme.factIds[0]!);
    const initech = await learn(hdb, store, { predicate: "works_at", object: "Initech", statement: "The owner works at Initech from 4 January 2027.", quote: "From 4 January I join Initech", validFrom: "2027-01-04", saidOn: "2026-12-10" }, "supersede");
    expect(initech.report.conflicts).toMatchObject({ pending: 0, scheduled: 1, superseded: 0 });
    expect(hdb.db.prepare("SELECT status, valid_to FROM fact WHERE id = ?").get(acme.factIds[0]!)).toEqual({ status: "active", valid_to: day("2027-01-04") });
    expect(heldAt(hdb, "works_at", "2026-12-20")).toEqual(["Acme"]);
    expect(heldAt(hdb, "works_at", "2027-02-01")).toEqual(["Initech"]);
  });

  it("a late import of an older fact never closes the newer one: it is the one closed", async () => {
    const { hdb, store } = setup();
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I live in York", validFrom: "2026-03-01", saidOn: "2026-03-02" });
    accept(store, york.factIds[0]!);
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lived in Leeds.", quote: "I lived in Leeds", validFrom: "2025-01-01", saidOn: "2025-01-05", kind: "import" }, "supersede");
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(leeds.factIds[0]!))
      .toEqual({ status: "superseded", superseded_by: york.factIds[0], valid_to: day("2026-03-01") });
    expect(hdb.db.prepare("SELECT status, valid_to FROM fact WHERE id = ?").get(york.factIds[0]!)).toEqual({ status: "active", valid_to: null });
    expect(heldAt(hdb, "lives_in", "2025-06-01")).toEqual(["Leeds"]);
    expect(heldAt(hdb, "lives_in", "2026-06-01")).toEqual(["York"]);
  });

  it("with no dates given, when each was said orders them", async () => {
    const { hdb, store } = setup();
    const first = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: null, saidOn: "2026-01-10" });
    accept(store, first.factIds[0]!);
    const second = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I live in York now", validFrom: null, saidOn: "2026-05-01" }, "supersede");
    accept(store, second.factIds[0]!);
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(first.factIds[0]!))
      .toEqual({ status: "superseded", superseded_by: second.factIds[0], valid_to: day("2026-05-01") });
  });

  it("a proposed (sensitive) successor never hides the active fact: a peer audience still sees it until the successor is activated, which closes it", async () => {
    const { hdb, store } = setup();
    // A peer's own lane: scope peer:p1, seen by the peer and the owner.
    const said = (text: string, on: string) => store.addEpisode({ kind: "message", principal: "peer:p1", trust: "peer", scope: "peer:p1", audience: ["peer:p1", "owner"],
      occurredAt: day(on), text }, "system:test");
    const fact = (episode: number, object: string, quote: string, validFrom: string, sensitive = false) => ({ facts: [{
      subject: { kind: "principal", name: "peer:p1" }, predicate: "lives_in", object: { literal: object }, statement: `peer:p1 lives in ${object}.`,
      quote: { episode, text: quote }, valid_from: validFrom, confidence: 0.9, terms: ["home", "address"], ...(sensitive ? { sensitivity: "personal" } : {}),
    }] });
    const first = said("I live in Leeds.", "2026-01-10");
    const leeds = await extractEpisodes({ db: hdb.db, store, call: model(fact(first, "Leeds", "I live in Leeds", "2026-01-10")).call, now: () => NOW }, { episodeIds: [first] });
    store.setStatus(leeds.factIds[0]!, "active", "owner");
    const second = said("I moved to York.", "2026-03-01");
    const york = await extractEpisodes({ db: hdb.db, store, call: model(fact(second, "York", "I moved to York", "2026-03-01", true), { decisions: [{ pair: 1, decision: "supersede" }] }).call, now: () => NOW },
      { episodeIds: [second] });
    const peerRun: RetrievalRun = { kind: "run", id: "r-1", role: "lead", audience: ["peer:p1", "owner"], asOf: NOW };
    const served = () => retrieve(hdb.db, peerRun, "where does the peer live? home", "tool", { maxFacts: 8, maxTokens: 1000 }, { now: () => NOW }).served;
    expect(served()).toEqual([`f:${leeds.factIds[0]}`]);
    store.setStatus(york.factIds[0]!, "active", "owner");
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(leeds.factIds[0]!))
      .toEqual({ status: "superseded", superseded_by: york.factIds[0], valid_to: day("2026-03-01") });
    expect(served()).toEqual([`f:${york.factIds[0]}`]);
    expect(hdb.db.prepare("SELECT action FROM knowledge_ledger WHERE target_kind = 'fact' AND target_id = ? ORDER BY id").all(String(leeds.factIds[0])))
      .toEqual([{ action: "fact.add" }, { action: "fact.status" }, { action: "fact.successor_pending" }, { action: "fact.status" }]);
  });

  it("a pending successor that is retracted drops the link, and the old fact stays as it was", async () => {
    const { hdb, store } = setup();
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    accept(store, leeds.factIds[0]!);
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02", sensitivity: "personal" }, "supersede");
    store.setStatus(york.factIds[0]!, "retracted", "owner");
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(leeds.factIds[0]!)).toEqual({ status: "active", superseded_by: null, valid_to: null });
  });

  it("unsure keeps both and raises one conflict review naming both facts", async () => {
    const { hdb, store } = setup();
    const first = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    accept(store, first.factIds[0]!);
    const second = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I am in York", validFrom: "2026-03-01", saidOn: "2026-03-01" }, "unsure");
    expect(hdb.db.prepare("SELECT kind, payload_json, status FROM memory_review WHERE kind = 'conflict'").all())
      .toEqual([{ kind: "conflict", payload_json: JSON.stringify({ factIds: [first.factIds[0], second.factIds[0]] }), status: "open" }]);
    expect(hdb.db.prepare("SELECT status FROM fact ORDER BY id").all()).toEqual([{ status: "active" }, { status: "active" }]);
  });

  const conflictItems = (hdb: Hdb) => hdb.db.prepare("SELECT payload_json, status FROM memory_review WHERE kind = 'conflict' ORDER BY id").all()
    .map((row) => ({ ...(JSON.parse((row as { payload_json: string }).payload_json) as object), status: (row as { status: string }).status }));
  const OWNER_RUN: RetrievalRun = { kind: "session", id: "s-1", role: "general", audience: ["owner"], asOf: NOW };

  it("a decision is applied at once, and waits for the owner as decided, not reviewed yet; keeping the older undoes it", async () => {
    const { hdb, store } = setup();
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02" }, "supersede");
    const [older, newer] = [leeds.factIds[0]!, york.factIds[0]!];
    expect(conflictItems(hdb)).toEqual([{ factIds: [older, newer], decided: "supersede", status: "open" }]);
    expect(reviewList(hdb.db, "owner").conflicts.map((item) => [item.decided, item.facts.map((fact) => fact.id)])).toEqual([["supersede", [older, newer]]]);
    // Decided is not disputed: neither fact is marked in what bots read.
    const lines = retrieve(hdb.db, OWNER_RUN, "where does the owner live? home", "tool", { maxFacts: 8, maxTokens: 1000 }, { now: () => NOW }).lines.join("\n");
    expect(lines).toContain("The owner lives in York.");
    expect(lines).not.toContain("(conflict)");
    const review = createKnowledgeReview(hdb.db, store);
    review.resolveConflict(reviewList(hdb.db, "owner").conflicts[0]!.reviewId, older);
    expect(hdb.db.prepare("SELECT id, status, superseded_by, valid_to FROM fact ORDER BY id").all())
      .toEqual([{ id: older, status: "active", superseded_by: null, valid_to: null }, { id: newer, status: "retracted", superseded_by: null, valid_to: null }]);
  });

  it("keeping both undoes a decided supersede; a coexist decision also waits as decided", async () => {
    const { hdb, store } = setup();
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02" }, "supersede");
    const review = createKnowledgeReview(hdb.db, store);
    review.resolveConflict(reviewList(hdb.db, "owner").conflicts[0]!.reviewId, "both");
    expect(hdb.db.prepare("SELECT id, status, superseded_by FROM fact ORDER BY id").all())
      .toEqual([{ id: leeds.factIds[0], status: "active", superseded_by: null }, { id: york.factIds[0], status: "active", superseded_by: null }]);
    const acme = await learn(hdb, store, { predicate: "works_at", object: "Acme", statement: "The owner works at Acme.", quote: "I work at Acme", validFrom: "2026-01-01", saidOn: "2026-01-02" });
    const globex = await learn(hdb, store, { predicate: "works_at", object: "Globex", statement: "The owner also works at Globex.", quote: "I also work at Globex on Fridays", validFrom: "2026-02-01", saidOn: "2026-02-02" }, "coexist");
    expect(conflictItems(hdb).slice(1)).toEqual([{ factIds: [acme.factIds[0], globex.factIds[0]], decided: "coexist", status: "open" }]);
  });

  it("keeping the newer settles a decided supersede without closing the older again", async () => {
    const { hdb, store } = setup();
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02" }, "supersede");
    const closes = () => (hdb.db.prepare("SELECT count(*) AS n FROM knowledge_ledger WHERE action = 'fact.status' AND target_id = ?").get(String(leeds.factIds[0])) as { n: number }).n;
    const before = closes();
    createKnowledgeReview(hdb.db, store).resolveConflict(reviewList(hdb.db, "owner").conflicts[0]!.reviewId, york.factIds[0]!);
    expect(closes()).toBe(before);
    expect(conflictItems(hdb)).toEqual([{ factIds: [leeds.factIds[0], york.factIds[0]], decided: "supersede", status: "accepted" }]);
  });

  it("with no model to decide, the conflict stays open and the older value reads as possibly outdated in search and the index", async () => {
    const { hdb, store } = setup();
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02" },
      new KnowledgeNoModelError("no model can do knowledge work now: no pool entry can serve knowledge"));
    expect(york.report).toMatchObject({ conflictsChecked: true, conflicts: { pairs: 1, superseded: 0, reviews: 1, undecided: "no model can do knowledge work now: no pool entry can serve knowledge" } });
    expect(conflictItems(hdb)).toEqual([{ factIds: [leeds.factIds[0], york.factIds[0]], status: "open" }]);
    expect(hdb.db.prepare("SELECT status FROM fact ORDER BY id").all()).toEqual([{ status: "active" }, { status: "active" }]);
    const lines = retrieve(hdb.db, OWNER_RUN, "where does the owner live? home", "tool", { maxFacts: 8, maxTokens: 1000 }, { now: () => NOW }).lines;
    expect(lines.find((line) => line.includes("Leeds"))).toMatch(/\(conflict\) \(possibly outdated\)$/);
    expect(lines.find((line) => line.includes("York"))).toMatch(/\(conflict\)$/);
    const index = pinnedFacts(hdb.db, OWNER_RUN, ["personal:owner"]).map(indexItem);
    expect(index).toEqual(expect.arrayContaining(["lives in Leeds (possibly outdated)", "lives in York"]));
  });

  it("no conflict call for an unrelated value of a many-valued predicate or with no active fact; a job never makes more than two calls, even when resumed", async () => {
    const { hdb, store } = setup();
    const likes = await learn(hdb, store, { predicate: "likes", object: "jazz", statement: "The owner likes jazz.", quote: "I like jazz", validFrom: null, saidOn: "2026-01-01" });
    accept(store, likes.factIds[0]!);
    expect((await learn(hdb, store, { predicate: "likes", object: "opera", statement: "The owner likes opera.", quote: "I like opera", validFrom: null, saidOn: "2026-01-02" })).calls).toBe(1);
    const leeds = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    accept(store, leeds.factIds[0]!);
    // The conflict call fails after the facts are in: the retry asks only the conflict question.
    await expect(learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-01" },
      new Error("the model timed out"))).rejects.toThrow(/timed out/);
    const york = (hdb.db.prepare("SELECT episode_id FROM fact_source ORDER BY rowid DESC LIMIT 1").get() as { episode_id: number }).episode_id;
    const retry = model({ decisions: [{ pair: 1, decision: "supersede" }] });
    const resumed = await extractEpisodes({ db: hdb.db, store, call: retry.call, now: () => NOW }, { episodeIds: [york] });
    expect(retry.prompts).toHaveLength(1);
    expect(resumed).toMatchObject({ replayed: true, report: { conflictsChecked: true, conflicts: { superseded: 1 } } });
    accept(store, resumed.factIds[0]!);
    expect(heldAt(hdb, "lives_in", "2026-04-01")).toEqual(["York"]);
  });
});

describe("changes of a many-valued predicate (memory eval fix M2)", () => {
  /** One job: an owner episode and the scripted extraction of one fact about
   * `subject`, then the conflict decisions when a check is asked. */
  async function say(hdb: Hdb, store: KnowledgeStore, subject: { kind: string; name: string }, predicate: string, statement: string, saidOn: string,
    decisions?: string[], validFrom: string | null = null) {
    const quote = statement.replace(/\.$/, "");
    // A day, or a local time such as 2026-11-17T11:05.
    const occurredAt = saidOn.includes("T") ? new Date(saidOn).getTime() : day(saidOn);
    const episode = store.addEpisode({ kind: "message", principal: "owner", trust: "owner", scope: "project:tidepool", audience: ["owner"], occurredAt, text: statement }, "system:test");
    const answers: unknown[] = [{ facts: [{ subject, predicate, object: { literal: quote }, statement, quote: { episode, text: quote }, valid_from: validFrom, confidence: 0.9 }] }];
    if (decisions) answers.push({ decisions: decisions.map((decision, index) => ({ pair: index + 1, decision })) });
    const scripted = model(...answers);
    const result = await extractEpisodes({ db: hdb.db, store, call: scripted.call, now: () => NOW }, { episodeIds: [episode] });
    for (const id of result.factIds) accept(store, id);
    return { id: result.factIds[0]!, calls: scripted.prompts.length, prompts: scripted.prompts, report: result.report };
  }
  const TIDEPOOL = { kind: "project", name: "Tidepool" };
  const status = (hdb: Hdb, id: number) => hdb.db.prepare("SELECT status, superseded_by FROM fact WHERE id = ?").get(id);

  it("an ORM swap: the new tool replaces the old one, which stays as history; an unrelated tool is not asked about", async () => {
    const { hdb, store } = setup();
    const prisma = await say(hdb, store, TIDEPOOL, "uses", "Tidepool uses Prisma as its ORM.", "2026-10-20");
    const playwright = await say(hdb, store, TIDEPOOL, "uses", "Tidepool uses Playwright for end-to-end tests.", "2026-11-05");
    expect(playwright.calls).toBe(1);
    const drizzle = await say(hdb, store, TIDEPOOL, "uses", "Tidepool uses Drizzle as its ORM, replacing Prisma.", "2026-11-17", ["supersede"]);
    expect(drizzle.calls).toBe(2);
    // One pair: the held ORM, not the test runner.
    expect(drizzle.prompts[1]).toContain("\"held\":{\"statement\":\"Tidepool uses Prisma as its ORM.\"");
    expect(drizzle.prompts[1]).not.toContain("Playwright");
    expect(drizzle.report.conflicts).toMatchObject({ pairs: 1, superseded: 1 });
    expect(status(hdb, prisma.id)).toEqual({ status: "superseded", superseded_by: drizzle.id });
    expect(status(hdb, playwright.id)).toEqual({ status: "active", superseded_by: null });
    // The current answer is the new tool; the old one is history, not served.
    const run: RetrievalRun = { kind: "session", id: "s-1", role: "builder", audience: ["owner"], project: "tidepool", asOf: NOW };
    const served = retrieve(hdb.db, run, "Which ORM does Tidepool use?", "tool", { maxFacts: 8, maxTokens: 1000 }).served;
    expect(served).toContain(`f:${drizzle.id}`);
    expect(served).not.toContain(`f:${prisma.id}`);
  });

  it("a change dated today, said after an undated fact said this morning, replaces it (live verification, 2026-12-20)", async () => {
    const { hdb, store } = setup();
    const prisma = await say(hdb, store, TIDEPOOL, "uses", "Tidepool uses Prisma as its ORM.", "2026-11-17T11:05");
    const drizzle = await say(hdb, store, TIDEPOOL, "uses", "Tidepool switched its ORM from Prisma to Drizzle.", "2026-11-17T11:10", ["supersede"], "2026-11-17");
    expect(drizzle.report.conflicts).toMatchObject({ pairs: 1, superseded: 1 });
    expect(status(hdb, prisma.id)).toEqual({ status: "superseded", superseded_by: drizzle.id });
    expect(status(hdb, drizzle.id)).toEqual({ status: "active", superseded_by: null });
  });

  it("a moved meeting and a moved deadline replace the old ones", async () => {
    const { hdb, store } = setup();
    const owner = { kind: "principal", name: "owner" };
    const tuesday = await say(hdb, store, owner, "plans", "The owner has a weekly sync call with Joanna Pike every Tuesday.", "2026-10-20");
    const thursday = await say(hdb, store, owner, "plans", "The owner's weekly sync call with Joanna Pike moved from Tuesday to Thursday.", "2026-11-10", ["supersede"]);
    expect(status(hdb, tuesday.id)).toEqual({ status: "superseded", superseded_by: thursday.id });
    const first = await say(hdb, store, TIDEPOOL, "deadline", "Tidepool's beta launch is due on 1 February 2027.", "2026-10-20");
    const fifteenth = await say(hdb, store, TIDEPOOL, "deadline", "Tidepool's beta launch moved to 15 February 2027.", "2026-12-02", ["supersede"]);
    expect(status(hdb, first.id)).toEqual({ status: "superseded", superseded_by: fifteenth.id });
  });

  it("a deadline moved the same day it was set: the decision supersedes, though both start that day", async () => {
    const { hdb, store } = setup();
    const first = await say(hdb, store, TIDEPOOL, "deadline", "Tidepool's beta launch is due on 1 February 2027.", "2026-12-02", undefined, "2027-02-01");
    const moved = await say(hdb, store, TIDEPOOL, "deadline", "Tidepool's beta launch moved to 15 February 2027.", "2026-12-02", ["supersede"], "2027-02-15");
    // Both hold from the day they were said (M6), so the start cannot order them: when each was said, then recorded, does.
    expect(hdb.db.prepare("SELECT count(DISTINCT valid_from) AS n FROM fact WHERE predicate = 'deadline'").get()).toEqual({ n: 1 });
    expect(moved.report.conflicts).toMatchObject({ pairs: 1, superseded: 1, reviews: 0 });
    expect(status(hdb, first.id)).toEqual({ status: "superseded", superseded_by: moved.id });
  });

  it("two roles for one person coexist when the model says both hold", async () => {
    const { hdb, store } = setup();
    const joanna = { kind: "person", name: "Joanna Pike" };
    const design = await say(hdb, store, joanna, "has_role", "Joanna Pike does most of the design on Tidepool.", "2026-10-20");
    const emails = await say(hdb, store, joanna, "has_role", "Joanna Pike designs all of Tidepool's emails.", "2026-12-01", ["coexist"]);
    expect(emails.calls).toBe(2);
    expect(status(hdb, design.id)).toEqual({ status: "active", superseded_by: null });
    expect(status(hdb, emails.id)).toEqual({ status: "active", superseded_by: null });
  });

  it("asks about at most three held values of a many-valued predicate: the closest, then the newest", async () => {
    const { hdb, store } = setup();
    for (const [index, tool] of ["Next.js", "Tailwind", "Clerk", "Fly.io"].entries()) {
      await say(hdb, store, TIDEPOOL, "uses", `Tidepool uses ${tool} for its frontend build.`, `2026-10-2${index}`, index ? ["coexist", "coexist", "coexist"] : undefined);
    }
    const vite = await say(hdb, store, TIDEPOOL, "uses", "Tidepool uses Vite for its frontend build now.", "2026-11-20", ["coexist", "coexist", "coexist"]);
    expect(vite.report.conflicts).toMatchObject({ pairs: 3, coexist: 3 });
    // All four are as close; the oldest is the one left out.
    expect(vite.prompts[1]).not.toContain("Next.js");
  });
});
