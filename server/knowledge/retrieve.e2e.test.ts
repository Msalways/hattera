// K-07 done check, end to end: on the hattera.db a server booted with
// features.routingSpine and features.knowledge opened and migrated, a
// knowledge_search-shaped call (retrieve at the tool moment) returns packed
// lines and writes a receipt. The facts are synthetic and written through the
// store before the server starts; the call runs while the server holds the
// file, on a second connection, as the K-13 tool will run inside it.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openHdb } from "../hdb/open.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { retrieve } from "./retrieve.ts";
import { createKnowledgeStore } from "./store.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;
let data = "";
let factId = 0;

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-knowledge-retrieve-",
    instances: () => ({}),
    seededInstances: 1,
    features: { knowledge: true },
    // Nothing here runs a model turn.
    enforcementChecks: [],
    prepare: (dir) => {
      data = dir;
      const hdb = openHdb({ dataDir: dir, appVersion: "0.0.0-e2e" });
      try {
        const store = createKnowledgeStore(hdb.db);
        const sam = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "system:e2e");
        factId = store.addFact({
          subjectEntityId: sam, predicate: "accountant_of", object: { literal: "owner" }, statement: "Sam Okafor is the owner's accountant.",
          scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
          terms: { extractorVersion: "e2e", terms: ["taxes", "bookkeeper"] },
        }, [], "owner");
      } finally {
        hdb.close();
      }
    },
  });
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("knowledge_search-shaped retrieval on the server's store (K-07)", () => {
  it("returns packed lines and writes a receipt", () => {
    expect(h.query("SELECT number FROM migrations WHERE number IN (47, 52) ORDER BY number")).toEqual([{ number: 47 }, { number: 52 }]);

    const db = new DatabaseSync(join(data, "hattera.db"), { timeout: 5_000 });
    try {
      const slice = retrieve(db, { kind: "session", id: "e2e-session", role: "lead", audience: ["owner"], asOf: Date.now() }, "who does my taxes?", "tool", { maxFacts: 8, maxTokens: 1000 });
      expect(slice.served).toEqual([`f:${factId}`]);
      expect(slice.lines[0]).toMatch(new RegExp(`^\\[f:${factId}\\] \\d{4}-\\d{2}-\\d{2} personal:owner: Sam Okafor is the owner's accountant\\.$`));
      expect(h.query("SELECT subject_id, moment, served_json FROM retrieval_receipt WHERE id = ?", slice.receiptId)).toEqual([
        { subject_id: "e2e-session", moment: "tool", served_json: JSON.stringify([`f:${factId}`]) },
      ]);
    } finally {
      db.close();
    }
  }, 60_000);
});
