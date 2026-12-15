// K-06 done check: the KS2 golden sequences (change, coexistence,
// future-dated, a late import of an older fact, unsure), through the real
// extraction (K-05) with a scripted model, over a real hattera.db. Each
// sequence says which fact holds at each "as of" date, and counts the
// model calls: at most two per job.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { extractEpisodes } from "./extract.ts";
import { retrieve, type RetrievalRun } from "./retrieve.ts";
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
    return JSON.stringify(next);
  } };
}

interface Said { predicate: string; object: string; statement: string; quote: string; validFrom: string | null; kind?: NewEpisode["kind"]; saidOn: string }

/** One job: an owner episode, the scripted extraction of one fact about the
 * owner, and the conflict decision when one is asked. */
async function learn(hdb: Hdb, store: KnowledgeStore, said: Said, decision?: string | Error) {
  const text = `${said.quote}.`;
  const episode = store.addEpisode({ kind: said.kind ?? "message", principal: "owner", trust: "owner", scope: "personal:owner", audience: ["owner"], occurredAt: day(said.saidOn), text }, "system:test");
  const answers: unknown[] = [{ facts: [{
    subject: { kind: "principal", name: "owner" }, predicate: said.predicate, object: { literal: said.object }, statement: said.statement,
    quote: { episode, text: said.quote }, valid_from: said.validFrom, confidence: 0.9, terms: ["home"],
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
    // York is only proposed: the close waits, Leeds stays active and linked to it.
    expect(york.report.conflicts).toEqual({ pairs: 1, superseded: 0, scheduled: 0, pending: 1, coexist: 0, reviews: 0 });
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(leeds.factIds[0]!))
      .toEqual({ status: "active", superseded_by: york.factIds[0], valid_to: null });
    accept(store, york.factIds[0]!);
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
    expect(initech.report.conflicts).toMatchObject({ pending: 1, scheduled: 0, superseded: 0 });
    accept(store, initech.factIds[0]!);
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

  it("a proposed successor never hides the active fact: a peer audience still sees it until the successor is activated, which closes it", async () => {
    const { hdb, store } = setup();
    // A peer's own lane: scope peer:p1, seen by the peer and the owner.
    const said = (text: string, on: string) => store.addEpisode({ kind: "message", principal: "peer:p1", trust: "peer", scope: "peer:p1", audience: ["peer:p1", "owner"],
      occurredAt: day(on), text }, "system:test");
    const fact = (episode: number, object: string, quote: string, validFrom: string) => ({ facts: [{
      subject: { kind: "principal", name: "peer:p1" }, predicate: "lives_in", object: { literal: object }, statement: `peer:p1 lives in ${object}.`,
      quote: { episode, text: quote }, valid_from: validFrom, confidence: 0.9, terms: ["home", "address"],
    }] });
    const first = said("I live in Leeds.", "2026-01-10");
    const leeds = await extractEpisodes({ db: hdb.db, store, call: model(fact(first, "Leeds", "I live in Leeds", "2026-01-10")).call, now: () => NOW }, { episodeIds: [first] });
    store.setStatus(leeds.factIds[0]!, "active", "owner");
    const second = said("I moved to York.", "2026-03-01");
    const york = await extractEpisodes({ db: hdb.db, store, call: model(fact(second, "York", "I moved to York", "2026-03-01"), { decisions: [{ pair: 1, decision: "supersede" }] }).call, now: () => NOW },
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
    const york = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I moved to York", validFrom: "2026-03-01", saidOn: "2026-03-02" }, "supersede");
    store.setStatus(york.factIds[0]!, "retracted", "owner");
    expect(hdb.db.prepare("SELECT status, superseded_by, valid_to FROM fact WHERE id = ?").get(leeds.factIds[0]!)).toEqual({ status: "active", superseded_by: null, valid_to: null });
  });

  it("unsure keeps both and raises one conflict review naming both facts", async () => {
    const { hdb, store } = setup();
    const first = await learn(hdb, store, { predicate: "lives_in", object: "Leeds", statement: "The owner lives in Leeds.", quote: "I live in Leeds", validFrom: "2026-01-10", saidOn: "2026-01-10" });
    accept(store, first.factIds[0]!);
    const second = await learn(hdb, store, { predicate: "lives_in", object: "York", statement: "The owner lives in York.", quote: "I am in York", validFrom: "2026-03-01", saidOn: "2026-03-01" }, "unsure");
    expect(hdb.db.prepare("SELECT kind, payload_json, status FROM memory_review").all())
      .toEqual([{ kind: "conflict", payload_json: JSON.stringify({ factIds: [first.factIds[0], second.factIds[0]] }), status: "open" }]);
    expect(hdb.db.prepare("SELECT status FROM fact ORDER BY id").all()).toEqual([{ status: "active" }, { status: "proposed" }]);
  });

  it("no conflict call for a many-valued predicate or with no active fact; a job never makes more than two calls, even when resumed", async () => {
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
    expect(resumed).toMatchObject({ replayed: true, report: { conflictsChecked: true, conflicts: { pending: 1 } } });
    accept(store, resumed.factIds[0]!);
    expect(heldAt(hdb, "lives_in", "2026-04-01")).toEqual(["York"]);
  });
});
