// K-06: entity resolution inside one scope, no model, over a real
// hattera.db in a temporary data folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { entropy, fuzzyAllowed, fuzzyMatches, jaccard, shingles } from "./minhash.ts";
import { findEntity, resolveEntity } from "./resolve.ts";
import { createKnowledgeStore } from "./store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function setup() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-resolve-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, store: createKnowledgeStore(hdb.db) };
}

const reviews = (hdb: Hdb) => hdb.db.prepare("SELECT kind, payload_json FROM memory_review ORDER BY id").all();

describe("entity resolution (K-06)", () => {
  it("\"Java\" the language and \"Java\" the island stay two entities: the kind must match too", () => {
    const { hdb, store } = setup();
    const language = resolveEntity(hdb.db, store, { kind: "topic", name: "Java", scope: "personal:owner" }, "system:test");
    const island = resolveEntity(hdb.db, store, { kind: "place", name: "Java", scope: "personal:owner" }, "system:test");
    expect(language.id).not.toBe(island.id);
    expect(resolveEntity(hdb.db, store, { kind: "place", name: "  java ", scope: "personal:owner" }, "system:test")).toEqual({ id: island.id, created: false });
  });

  it("\"Sam\" in personal:owner and in peer:p1 stay two: resolution never leaves its scope", () => {
    const { hdb, store } = setup();
    const mine = resolveEntity(hdb.db, store, { kind: "person", name: "Sam", scope: "personal:owner" }, "system:test");
    const theirs = resolveEntity(hdb.db, store, { kind: "person", name: "Sam", scope: "peer:p1" }, "system:test");
    expect(mine.id).not.toBe(theirs.id);
    expect(findEntity(hdb.db, { kind: "person", name: "Sam", scope: "peer:p1" })).toBe(theirs.id);
  });

  it("\"Sam O.\" resolves to \"Sam Okafor\" by alias", () => {
    const { hdb, store } = setup();
    const sam = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner", aliases: [{ alias: "Sam O.", source: "owner" }] }, "owner");
    expect(resolveEntity(hdb.db, store, { kind: "person", name: "sam o.", scope: "personal:owner" }, "system:test")).toEqual({ id: sam, created: false });
  });

  it("a near-identical long name matches by MinHash; a short one is gated, made new, and offered for a merge review", () => {
    const { hdb, store } = setup();
    const acme = store.addEntity({ kind: "org", name: "Acme Industries Limited", scope: "personal:owner" }, "owner");
    expect(resolveEntity(hdb.db, store, { kind: "org", name: "Acme Industries Limited.", scope: "personal:owner" }, "system:test")).toEqual({ id: acme, created: false });
    const okafor = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "personal:owner" }, "owner");
    const sam = resolveEntity(hdb.db, store, { kind: "person", name: "Sam", scope: "personal:owner" }, "system:test");
    expect(sam.created).toBe(true);
    expect(reviews(hdb)).toEqual([{ kind: "merge_entities", payload_json: JSON.stringify({ entityIds: [sam.id, okafor], scope: "personal:owner" }) }]);
    // Unrelated names raise no review.
    resolveEntity(hdb.db, store, { kind: "person", name: "Ada Byron", scope: "personal:owner" }, "system:test");
    expect(reviews(hdb)).toHaveLength(1);
  });

  it("the owner is a fixed principal, made once by the system; any other principal name is refused", () => {
    const { hdb, store } = setup();
    const owner = resolveEntity(hdb.db, store, { kind: "principal", name: "owner", scope: "personal:owner" }, "system:knowledge-extract");
    expect(resolveEntity(hdb.db, store, { kind: "principal", name: "owner", scope: "personal:owner" }, "system:knowledge-extract")).toEqual({ id: owner.id, created: false });
    expect(hdb.db.prepare("SELECT actor FROM knowledge_ledger WHERE action = 'entity.add'").all()).toEqual([{ actor: "system:principals" }]);
    expect(() => resolveEntity(hdb.db, store, { kind: "principal", name: "Mallory", scope: "personal:owner" }, "system:knowledge-extract")).toThrow(/not a principal/);
    expect(findEntity(hdb.db, { kind: "principal", name: "owner", scope: "peer:p1" })).toBeNull();
  });

  it("minhash helpers", () => {
    expect(fuzzyAllowed("Sam")).toBe(false);
    expect(fuzzyAllowed("aaaaaaaaaa")).toBe(false);
    expect(entropy("aaaa")).toBe(0);
    expect(fuzzyAllowed("Sam Okafor")).toBe(true);
    expect(jaccard(shingles("abcd"), shingles("abcd"))).toBe(1);
    expect(fuzzyMatches("Acme Industries Ltd", [{ id: 2, name: "Globex Corporation" }])).toEqual([]);
  });
});
