// K-07: retrieve() latency on 100,000 synthetic facts (ST7 target: p95
// under 150 ms). The facts are generated, about 2,000 fictional people and
// projects with statements, enrichment terms and entity links, and inserted
// through the store in one transaction. The p95 is printed so the run that
// recorded it can be quoted.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { createKnowledgeStore } from "./store.ts";
import { retrieve, type RetrievalRun } from "./retrieve.ts";

const FACTS = 100_000;
const ENTITIES = 2_000;
const NOW = Date.UTC(2026, 11, 15);
const FIRST = ["Ada", "Bo", "Cy", "Dee", "Eli", "Fay", "Gus", "Hal", "Ivy", "Jo", "Kai", "Lu", "Mo", "Ned", "Oz", "Pia", "Quin", "Rex", "Sol", "Tia"];
const LAST = ["Arden", "Brook", "Crane", "Dale", "Ennis", "Frost", "Grove", "Hale", "Irwin", "Judd", "Kerr", "Lowe", "Marsh", "Noble", "Orr", "Pike", "Quill", "Rowe", "Shaw", "Tate"];
const TOPICS = ["invoice", "garden", "dentist", "flight", "budget", "recipe", "deadline", "contract", "holiday", "piano", "lease", "server", "release", "tax", "insurance", "school", "gym", "laptop", "meeting", "birthday"];
const VERBS = ["handles", "reviews", "books", "pays", "plans", "tracks", "fixes", "signs", "cancels", "moves"];
const TERMS = ["money", "travel", "health", "home", "work", "family", "music", "learning", "paperwork", "celebration"];

let hdb: Hdb | undefined;
afterAll(() => hdb?.close());

describe("retrieve() latency (K-07, ST7)", () => {
  it("answers in under 150 ms at p95 over 100,000 facts", () => {
    hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-retrieve-perf-")), appVersion: "9.9.9", now: () => new Date(1_000) });
    const store = createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 });
    hdb.db.exec("BEGIN");
    const entities: number[] = [];
    for (let index = 0; index < ENTITIES; index += 1) {
      const name = `${FIRST[index % FIRST.length]} ${LAST[Math.floor(index / FIRST.length) % LAST.length]} ${index}`;
      entities.push(store.addEntity({ kind: "person", name, scope: index % 4 === 0 ? "project:p1" : "personal:owner" }, "system:perf"));
    }
    for (let index = 0; index < FACTS; index += 1) {
      const subject = entities[index % ENTITIES]!;
      const linked = index % 3 === 0 ? entities[(index * 7 + 13) % ENTITIES]! : undefined;
      const topic = TOPICS[(index * 11) % TOPICS.length]!;
      store.addFact({
        subjectEntityId: subject, predicate: "related_to", object: linked === undefined ? { literal: topic } : { entityId: linked },
        statement: `Person ${index % ENTITIES} ${VERBS[index % VERBS.length]} the ${topic} item number ${index}.`,
        scope: index % 4 === 0 ? "project:p1" : "personal:owner", audience: index % 5 === 0 ? ["owner", "peer:p1"] : ["owner"],
        status: index % 10 === 0 ? "proposed" : "active", confidence: 0.8, trust: "owner",
        terms: { extractorVersion: "perf", terms: [TERMS[index % TERMS.length]!, TERMS[(index * 3) % TERMS.length]!] },
      }, [], "owner");
    }
    hdb.db.exec("COMMIT");

    const owner: RetrievalRun = { kind: "session", id: "s-perf", role: "lead", audience: ["owner"], asOf: NOW };
    const peer: RetrievalRun = { kind: "run", id: "r-perf", role: "lead", audience: ["owner", "peer:p1"], asOf: NOW };
    const queries = [
      "who handles the invoice", "when is the dentist", "Ada Arden 0 travel plans", "what about money and paperwork", "Kai Brook 30",
      "the garden lease", "Sol Crane 58 birthday", "flight budget", "piano learning", "who fixes the laptop server",
    ];
    const timings: number[] = [];
    for (let round = 0; round < 4; round += 1) {
      for (const [index, query] of queries.entries()) {
        const start = performance.now();
        const slice = retrieve(hdb.db, index % 2 === 0 ? owner : peer, query, "tool", { maxFacts: 8, maxTokens: 1000 });
        timings.push(performance.now() - start);
        expect(slice.lines.length).toBeGreaterThan(0);
      }
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.ceil(timings.length * 0.95) - 1]!;
    const p50 = timings[Math.ceil(timings.length * 0.5) - 1]!;
    console.log(`retrieve() over ${FACTS} facts: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${timings.at(-1)!.toFixed(1)} ms (${timings.length} calls)`);
    expect(p95).toBeLessThan(150);
  }, hostTimeout(300_000));
});
