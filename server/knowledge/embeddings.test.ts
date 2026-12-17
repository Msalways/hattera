// K-19: turning the vector search add-on on and off, the backfill, search
// with vectors and the embedding tier of resolution, all on the fake
// embedder (deterministic vectors, no model) and the brute-force index. One
// test runs the switch through the real embedder child (fake-process.ts).
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createComponentInstaller, createComponentLedger } from "./components/download.ts";
import { SHIPPED_COMPONENT_MANIFEST } from "./components/manifest.ts";
import { createKnowledgeCorrections } from "./corrections.ts";
import { createEmbedderClient, forkEmbedder } from "./embedder/client.ts";
import { FAKE_MODEL_ID, fakeEmbed } from "./embedder/fake.ts";
import type { EmbedMode } from "./embedder/protocol.ts";
import { createEmbeddings, EmbeddingsRefusal, factText, type Embeddings, type EmbeddingsEmbedder } from "./embeddings.ts";
import { EMBEDDING_MATCH, findEntity, resolveEntity } from "./resolve.ts";
import { retrieve, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeStore, normaliseName, type KnowledgeStore } from "./store.ts";
import { bruteForceIndex, VECTORS_FILE } from "./vector-index.ts";
import { dot } from "./vector-math.ts";

const NOW = Date.UTC(2026, 11, 17);
const RUN: RetrievalRun = { kind: "session", id: "s-embeddings", role: "lead", audience: ["owner"], asOf: NOW };
const BUDGET = { maxFacts: 8, maxTokens: 2_000 };
const opened: Hdb[] = [];
const services: Embeddings[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(dataDir = mkdtempSync(join(tmpdir(), "omb-embeddings-"))) {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", now: () => new Date(1_000) });
  opened.push(hdb);
  const store = createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 });
  return { hdb, store, dataDir };
}

/** The fake embedder in process. `gate` holds each call until it settles;
 * `rewrite` maps a text before embedding (a stand-in for meaning). */
function fakeEmbedder(options: { gate?: () => Promise<void>; rewrite?: (text: string) => string; fail?: () => Error | null } = {}) {
  let answered = false;
  const calls: { texts: string[]; mode: EmbedMode }[] = [];
  const embedder: EmbeddingsEmbedder & { calls: typeof calls } = {
    calls,
    async embed(texts, mode) {
      calls.push({ texts: [...texts], mode });
      await options.gate?.();
      const failure = options.fail?.();
      if (failure) throw failure;
      answered = true;
      return texts.map((text) => fakeEmbed(options.rewrite ? options.rewrite(text) : text, mode));
    },
    modelId: () => (answered ? FAKE_MODEL_ID : null),
    status: () => ({ state: answered ? "ready" : "stopped" }),
    reset: () => undefined,
    stop: () => undefined,
  };
  return embedder;
}

function service(hdb: Hdb, dataDir: string, embedder: EmbeddingsEmbedder, extra: { blockers?: () => string[]; removed?: string[] } = {}) {
  const removed: string[] = [];
  const embeddings = createEmbeddings({
    db: hdb.db, embedder, batchSize: 100, pauseMs: 0, sweepMs: 60_000, now: () => NOW,
    components: { blockers: extra.blockers ?? (() => []), remove: () => { removed.push("all"); return ["sqlite-vec", "runtime", "model"]; } },
    openIndex: () => bruteForceIndex(hdb.db, { vectorsFile: join(dataDir, VECTORS_FILE) }),
  });
  services.push(embeddings);
  return { embeddings, removed };
}

function seedFacts(store: KnowledgeStore, count: number): number[] {
  const subjects = ["Sam Okafor", "Rita Lane", "Harbor Launch", "Blue Kettle"].map((name) => store.addEntity({ kind: "person", name, scope: "personal:owner" }, "system:test"));
  return Array.from({ length: count }, (_, index) => store.addFact({
    subjectEntityId: subjects[index % subjects.length]!, predicate: "related_to", object: { literal: `v${index}` },
    statement: `Note ${index} about ${["taxes", "dogs", "launch dates", "tea"][index % 4]} and item${index}.`,
    scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
  }, [], "owner"));
}

const vectorRows = (hdb: Hdb) => Number((hdb.db.prepare("SELECT count(*) AS n FROM fact_embedding").get() as { n: number }).n);

describe("turning the add-on on", () => {
  it("is refused with the reason while the shipped manifest has empty hashes, and embeds nothing", async () => {
    const { hdb, dataDir } = open();
    const installer = createComponentInstaller({ root: join(dataDir, "components"), platform: "darwin", arch: "arm64",
      manifest: SHIPPED_COMPONENT_MANIFEST, ledger: createComponentLedger(hdb.db), fetch: async () => { throw new Error("no network in tests"); } });
    const embedder = fakeEmbedder();
    const { embeddings } = service(hdb, dataDir, embedder, { blockers: () => installer.plan().blockers });
    await expect(embeddings.turnOn("person")).rejects.toThrow(EmbeddingsRefusal);
    await expect(embeddings.turnOn("person")).rejects.toThrow(/cannot be turned on yet: .*no pinned (hash|integrity|version)/);
    expect(embedder.calls).toEqual([]);
    expect(embeddings.status()).toMatchObject({ enabled: false, index: null });
    expect(embeddings.status().blockers.length).toBeGreaterThan(0);
  });

  it("is refused when the embedder cannot start, and stays off", async () => {
    const { hdb, dataDir } = open();
    const embedder = fakeEmbedder({ fail: () => Object.assign(new Error("The embedding runtime is not installed."), { code: "unavailable" }) });
    const { embeddings } = service(hdb, dataDir, embedder);
    await expect(embeddings.turnOn("person")).rejects.toThrow(/did not start \(The embedding runtime is not installed\.\)/);
    expect(embeddings.status().enabled).toBe(false);
  });

  it("backfills 2,000 facts to 100% in the background, serving search throughout", async () => {
    const { hdb, store, dataDir } = open();
    seedFacts(store, 2_000);
    let release: () => void = () => undefined;
    let held = true;
    const embedder = fakeEmbedder({ gate: () => (held ? new Promise<void>((done) => { release = done; }) : Promise.resolve()) });
    const { embeddings } = service(hdb, dataDir, embedder);
    const on = embeddings.turnOn("person");
    release();
    held = false;
    let status = await on;
    expect(status).toMatchObject({ enabled: true, modelId: FAKE_MODEL_ID, facts: 2_000, index: "brute-force" });
    // Search answers between batches while the backfill runs.
    let searches = 0;
    while (embeddings.status().backfilling) {
      const slice = retrieve(hdb.db, RUN, "item7 taxes", "tool", BUDGET, { now: () => NOW });
      expect(slice.abstained).toBe(false);
      searches += 1;
      await new Promise((done) => setImmediate(done));
    }
    await embeddings.idle();
    status = embeddings.status();
    expect(status).toMatchObject({ embedded: 2_000, facts: 2_000, backfilling: false, error: null });
    expect(searches).toBeGreaterThan(0);
    expect(vectorRows(hdb)).toBe(2_000);
    // Each fact was embedded once, as a document, with its text (A1).
    const documents = embedder.calls.filter((call) => call.mode === "document").flatMap((call) => call.texts);
    expect(documents).toHaveLength(2_000);
    expect(documents[0]).toBe(factText({ statement: "Note 0 about taxes and item0.", aliases: "", scope: "personal:owner" }));
    expect(documents[0]).toBe("Note 0 about taxes and item0. (personal owner)");
  });

  it("resumes after a restart in the middle of the backfill", async () => {
    const { hdb, store, dataDir } = open();
    seedFacts(store, 450);
    let batches = 0;
    const first = fakeEmbedder({ gate: async () => { batches += 1; } });
    const before = service(hdb, dataDir, first);
    await before.embeddings.turnOn("person");
    // Stop the first service after a batch or two, as a restart would.
    while (vectorRows(hdb) === 0) await new Promise((done) => setImmediate(done));
    await before.embeddings.close();
    const done = vectorRows(hdb);
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(450);

    const second = fakeEmbedder();
    const after = service(hdb, dataDir, second);
    // The embedder answers before the first document batch: as after a restart, the child is up again.
    await second.embed(["warm"], "query");
    after.embeddings.start();
    await after.embeddings.idle();
    expect(vectorRows(hdb)).toBe(450);
    expect(second.calls.filter((call) => call.mode === "document").flatMap((call) => call.texts)).toHaveLength(450 - done);
    expect(batches).toBeGreaterThan(0);
  });

  it("finds a fact written during the backfill at once by keywords, then embeds it", async () => {
    const { hdb, store, dataDir } = open();
    seedFacts(store, 300);
    let release: () => void = () => undefined;
    const gates: Promise<void>[] = [];
    const embedder = fakeEmbedder({ gate: () => { const gate = new Promise<void>((done) => { release = done; }); gates.push(gate); return gate; } });
    const { embeddings } = service(hdb, dataDir, embedder);
    const on = embeddings.turnOn("person");
    release();
    await on;
    while (gates.length < 2) await new Promise((done) => setImmediate(done));
    const quokka = store.addFact({
      subjectEntityId: store.addEntity({ kind: "person", name: "Quinn Ash", scope: "personal:owner" }, "system:test"), predicate: "related_to", object: { literal: "q" },
      statement: "Quinn Ash keeps a quokka named Biscuit.", scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
    }, [], "owner");
    embeddings.poke();
    expect(retrieve(hdb.db, RUN, "quokka Biscuit", "tool", BUDGET, { now: () => NOW }).served).toEqual([`f:${quokka}`]);
    expect(hdb.db.prepare("SELECT 1 FROM fact_embedding WHERE fact_id = ?").get(quokka)).toBeUndefined();
    // Let the backfill run to the end.
    const drain = setInterval(() => release(), 1);
    try {
      await embeddings.idle();
    } finally {
      clearInterval(drain);
    }
    expect(hdb.db.prepare("SELECT model_id FROM fact_embedding WHERE fact_id = ?").get(quokka)).toEqual({ model_id: FAKE_MODEL_ID });
    expect(embeddings.status()).toMatchObject({ embedded: 301, facts: 301 });
  });
});

describe("search with vectors", () => {
  // A stand-in for meaning: the fake embedder sees the paraphrase as the
  // words of the fact it means, as a real model would place them close.
  const PARAPHRASE = "who handles my taxes";
  const rewrite = (text: string) => (text === PARAPHRASE ? "Sam Okafor is the owner's accountant." : text);

  it("adds the nearest visible facts as a third list, finding one keywords miss", async () => {
    const { hdb, store, dataDir } = open();
    const sam = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:test");
    const target = store.addFact({ subjectEntityId: sam, predicate: "related_to", object: { literal: "x" }, statement: "Sam Okafor is the owner's accountant.",
      scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" }, [], "owner");
    store.addFact({ subjectEntityId: store.addEntity({ kind: "person", name: "Rita Lane", scope: "personal:owner" }, "system:test"), predicate: "related_to", object: { literal: "y" },
      statement: "Rita Lane walks the dog on Tuesdays.", scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" }, [], "owner");
    const embedder = fakeEmbedder({ rewrite });
    const { embeddings } = service(hdb, dataDir, embedder);
    await embeddings.turnOn("person");
    await embeddings.idle();

    const keywords = retrieve(hdb.db, RUN, "who handles my taxes", "tool", BUDGET, { now: () => NOW });
    expect(keywords.abstained).toBe(true);
    const vector = await embeddings.queryVector("who handles my taxes");
    expect(vector).not.toBeNull();
    const slice = retrieve(hdb.db, RUN, "who handles my taxes", "tool", BUDGET, { now: () => NOW, vector: vector! });
    expect(slice.abstained).toBe(false);
    expect(slice.served[0]).toBe(`f:${target}`);
    expect(slice.candidates.vector[0]).toBe(target);
    const receipt = hdb.db.prepare("SELECT lists_json, decisions_json FROM retrieval_receipt WHERE id = ?").get(slice.receiptId) as { lists_json: string; decisions_json: string };
    expect(JSON.parse(receipt.lists_json).vector[0][0]).toBe(target);
    expect(JSON.parse(receipt.decisions_json).vectors).toEqual({ index: "brute-force", model: FAKE_MODEL_ID });
  });

  it("never ranks a fact the run's audience may not see", async () => {
    const { hdb, store, dataDir } = open();
    const peer = store.addEntity({ kind: "person", name: "Shared Plan", scope: "peer:p1" }, "system:test");
    const visible = store.addFact({ subjectEntityId: peer, predicate: "related_to", object: { literal: "x" }, statement: "The shared plan ships in May.",
      scope: "peer:p1", audience: ["owner", "peer:p1"], status: "active", confidence: 0.9, trust: "owner" }, [], "owner");
    const hidden = store.addFact({ subjectEntityId: store.addEntity({ kind: "person", name: "Owner Plan", scope: "personal:owner" }, "system:test"), predicate: "related_to",
      object: { literal: "y" }, statement: "The private plan ships in May.", scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" }, [], "owner");
    const { embeddings } = service(hdb, dataDir, fakeEmbedder());
    await embeddings.turnOn("person");
    await embeddings.idle();
    const vector = (await embeddings.queryVector("private plan ships in May"))!;
    const peerRun: RetrievalRun = { kind: "run", id: "peer-run", role: "lead", audience: ["peer:p1"], asOf: NOW };
    const slice = retrieve(hdb.db, peerRun, "private plan ships in May", "tool", BUDGET, { now: () => NOW, vector });
    expect(slice.candidates.vector).toEqual([visible]);
    expect(slice.text).not.toContain("private plan");
    expect(slice.served).not.toContain(`f:${hidden}`);
  });

  it("goes on with keywords when the add-on is off or the embedder does not answer in time", async () => {
    const { hdb, dataDir } = open();
    const never = fakeEmbedder({ gate: () => new Promise<void>(() => undefined) });
    const off = service(hdb, dataDir, never);
    expect(await off.embeddings.queryVector("anything")).toBeNull();
    expect(never.calls).toEqual([]);

    const slow = fakeEmbedder();
    const { embeddings } = service(hdb, dataDir, slow);
    await embeddings.turnOn("person");
    slow.embed = () => new Promise(() => undefined);
    const started = Date.now();
    expect(await embeddings.queryVector("anything", 50)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("turning the add-on off", () => {
  it("removes every vector and leaves keyword results byte-identical to before it was on", async () => {
    const { hdb, store, dataDir } = open();
    seedFacts(store, 60);
    const queries = ["item7 taxes", "Sam Okafor", "launch dates", "nothing matches this"];
    const ask = () => queries.map((query) => {
      const slice = retrieve(hdb.db, RUN, query, "tool", BUDGET, { now: () => NOW });
      return { text: slice.text, served: slice.served, abstained: slice.abstained };
    });
    const before = ask();
    const { embeddings, removed } = service(hdb, dataDir, fakeEmbedder());
    await embeddings.turnOn("person");
    await embeddings.idle();
    expect(vectorRows(hdb)).toBe(60);
    writeFileSync(join(dataDir, VECTORS_FILE), "a vec0 mirror");

    const answer = embeddings.turnOff("person");
    expect(answer).toMatchObject({ enabled: false, modelId: null, embedded: 0, index: null, removed: [] });
    expect(vectorRows(hdb)).toBe(0);
    expect(existsSync(join(dataDir, VECTORS_FILE))).toBe(false);
    expect(hdb.db.prepare("SELECT enabled, model_id, changed_by FROM embedding_state").get()).toEqual({ enabled: 0, model_id: null, changed_by: "person" });
    expect(ask()).toEqual(before);
    expect(removed).toEqual([]);
    expect(await embeddings.queryVector("item7")).toBeNull();
  });

  it("deletes all three components when the owner asks", async () => {
    const { hdb, dataDir } = open();
    const { embeddings, removed } = service(hdb, dataDir, fakeEmbedder());
    await embeddings.turnOn("person");
    expect(embeddings.turnOff("person", { deleteComponents: true }).removed).toEqual(["sqlite-vec", "runtime", "model"]);
    expect(removed).toEqual(["all"]);
  });

  it("finishes an off that a restart interrupted", () => {
    const { hdb, store, dataDir } = open();
    const [fact] = seedFacts(store, 1);
    bruteForceIndex(hdb.db).upsert([{ factId: fact!, scope: "personal:owner", vector: fakeEmbed("x") }], FAKE_MODEL_ID, NOW);
    const { embeddings } = service(hdb, dataDir, fakeEmbedder());
    embeddings.start();
    expect(vectorRows(hdb)).toBe(0);
  });
});

describe("privacy delete (K-15) with vectors", () => {
  it("removes the deleted fact's vector, and the backfill does not bring it back", async () => {
    const { hdb, store, dataDir } = open();
    const [first, second] = seedFacts(store, 2);
    const { embeddings } = service(hdb, dataDir, fakeEmbedder());
    await embeddings.turnOn("person");
    await embeddings.idle();
    expect(vectorRows(hdb)).toBe(2);
    const report = createKnowledgeCorrections(hdb.db, store).privacyDelete({ factIds: [first!] });
    embeddings.forget(report.facts);
    expect(hdb.db.prepare("SELECT fact_id FROM fact_embedding").all()).toEqual([{ fact_id: second }]);
    embeddings.poke();
    await embeddings.idle();
    expect(hdb.db.prepare("SELECT fact_id FROM fact_embedding").all()).toEqual([{ fact_id: second }]);
  });
});

describe("the backfill and a failing embedder", () => {
  it("stops on a degraded embedder with the reason, and search keeps answering", async () => {
    const { hdb, store, dataDir } = open();
    seedFacts(store, 10);
    let calls = 0;
    // The probe of turning on succeeds; every batch after it fails.
    const embedder = fakeEmbedder({ fail: () => (++calls > 1 ? Object.assign(new Error("The embedder crashed 3 times."), { code: "degraded" }) : null) });
    const { embeddings } = service(hdb, dataDir, embedder);
    await embeddings.turnOn("person");
    await embeddings.idle();
    expect(embeddings.status()).toMatchObject({ enabled: true, embedded: 0, backfilling: false, error: "The embedder crashed 3 times." });
    expect(retrieve(hdb.db, RUN, "item3", "tool", BUDGET, { now: () => NOW }).abstained).toBe(false);
    expect(await embeddings.queryVector("item3")).toBeNull();
  });
});

describe("the embedding tier of entity resolution", () => {
  it("matches a name at cosine 0.95 or more to a live entity of the same kind and scope, only", async () => {
    const { hdb, store } = open();
    const acme = store.addEntity({ kind: "org", name: "Acme Corporation Berlin", scope: "personal:owner" }, "system:test");
    store.addEntity({ kind: "person", name: "Berlin Corporation Acme", scope: "personal:owner" }, "system:test");
    const names = new Map(["Acme Corporation Berlin", "Berlin Acme Corporation", "Berlin Corporation Acme", "Zenith Labs Munich"].map((name) => [normaliseName(name), fakeEmbed(name)]));
    expect(dot(names.get("acme corporation berlin")!, names.get("berlin acme corporation")!)).toBeGreaterThanOrEqual(EMBEDDING_MATCH);
    const ref = { kind: "org" as const, name: "Berlin Acme Corporation", scope: "personal:owner" };
    // Without vectors the reordered name is a new entity; with them it is Acme.
    expect(findEntity(hdb.db, ref)).toBeNull();
    expect(findEntity(hdb.db, ref, names)).toBe(acme);
    expect(findEntity(hdb.db, { ...ref, name: "Zenith Labs Munich" }, names)).toBeNull();
    expect(findEntity(hdb.db, { ...ref, scope: "project:x" }, names)).toBeNull();
    expect(resolveEntity(hdb.db, store, ref, "system:test", names)).toEqual({ id: acme, created: false });
  });

  it("embeds names only while the add-on is on, and caches them", async () => {
    const { hdb, dataDir } = open();
    const embedder = fakeEmbedder();
    const { embeddings } = service(hdb, dataDir, embedder);
    expect(await embeddings.nameVectors(["Acme"])).toBeNull();
    await embeddings.turnOn("person");
    const first = await embeddings.nameVectors(["Acme", "acme ", "Zenith"]);
    expect([...first!.keys()]).toEqual(["acme", "zenith"]);
    const calls = embedder.calls.length;
    await embeddings.nameVectors(["Acme"]);
    expect(embedder.calls.length).toBe(calls);
  });
});

describe("through the real embedder child", () => {
  it("turns on, backfills and searches with the fake embedder process", async () => {
    const { hdb, store, dataDir } = open();
    seedFacts(store, 40);
    const client = createEmbedderClient({ spawn: () => forkEmbedder(fileURLToPath(new URL("./embedder/fake-process.ts", import.meta.url))) });
    try {
      const { embeddings } = service(hdb, dataDir, client);
      await embeddings.turnOn("person");
      await embeddings.idle();
      expect(embeddings.status()).toMatchObject({ enabled: true, modelId: FAKE_MODEL_ID, embedded: 40, embedder: { state: "ready", modelId: FAKE_MODEL_ID } });
      const vector = await embeddings.queryVector("item9 dogs");
      expect(retrieve(hdb.db, RUN, "item9 dogs", "tool", BUDGET, { now: () => NOW, vector: vector! }).candidates.vector.length).toBeGreaterThan(0);
    } finally {
      client.stop();
    }
  });
});
