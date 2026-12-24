// K-09: run audience, peer scope and the 3.4 scope matrix. Every test opens
// hattera.db in its own temporary data folder; facts go in through the
// store and come out through retrieve(), the one read path.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRunStore } from "../routing/runs.ts";
import { isOwnerOnly, principalOfSender, roleScopes, speakerOf, turnAudience } from "./audience.ts";
import { retrieve, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./store.ts";

const NOW = Date.UTC(2026, 11, 15);
const BUDGET = { maxFacts: 8, maxTokens: 1000 };
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): { hdb: Hdb; store: KnowledgeStore } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-audience-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, store: createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 }) };
}

/** One active fact whose statement carries a word found nowhere else. */
function fact(store: KnowledgeStore, word: string, scope: string, audience: string[], subjectName = `${word} subject`): number {
  const subject = store.addEntity({ kind: "topic", name: subjectName, scope }, "system:test");
  return store.addFact({
    subjectEntityId: subject, predicate: "related_to", object: { literal: "x" }, statement: `The ${word} note is here.`,
    scope, audience, status: "active", confidence: 0.9, trust: "owner",
  }, [], "owner");
}

/** Whether a run's search can reach the fact carrying `word` at all. */
const reaches = (hdb: Hdb, run: RetrievalRun, word: string, id: number) =>
  retrieve(hdb.db, run, word, "tool", BUDGET, { now: () => NOW }).candidates.fts.includes(id);

const run = (role: string, audience: string[], project?: string): RetrievalRun =>
  ({ kind: "run", id: "r-1", role, audience, asOf: NOW, ...(project ? { project } : {}) });

describe("the 3.4 scope matrix (K-09)", () => {
  // One fact per cell row: scope, the fact's own audience, a unique word.
  const FACTS = {
    personal: ["personal:owner", ["owner"]],
    prefs: ["work_prefs:owner", ["owner"]],
    prefsWidened: ["work_prefs:owner", ["owner", "peer:p1"]],
    ownProject: ["project:x", ["owner"]],
    sharedProject: ["project:x", ["owner", "peer:p1"]],
    peerProject: ["project:y", ["owner", "peer:p1"]],
    builderRole: ["role:builder", ["owner", "peer:p1"]],
    thisRun: ["run:r-1", ["owner", "peer:p1"]],
    otherRun: ["run:r-2", ["owner", "peer:p1"]],
    peerScope: ["peer:p1", ["owner", "peer:p1"]],
    legacy: ["legacy:bot-a", ["owner"]],
  } as const satisfies Record<string, readonly [string, readonly string[]]>;
  type Cell = keyof typeof FACTS;

  // The columns of 3.4, each as a run: who it is for and what it sees.
  const COLUMNS: Record<string, { run: RetrievalRun; sees: Cell[] }> = {
    "owner 1:1 lead": { run: run("lead", ["owner"]),
      sees: ["personal", "prefs", "prefsWidened", "ownProject", "sharedProject", "peerProject", "thisRun", "peerScope", "legacy"] },
    // 0078: a peer reads only its own run and its own scope unless the owner grants more.
    "lead with a peer": { run: run("lead", ["peer:p1"]), sees: ["thisRun", "peerScope"] },
    // A dev role reads the owner's work preferences, its project, its role and its run (0077, 0078).
    "dev role on project x": { run: run("builder", ["owner"], "x"),
      sees: ["prefs", "prefsWidened", "ownProject", "sharedProject", "builderRole", "thisRun"] },
    // A coding bot's own conversation, or a delegated run with no role (0077, 0078).
    "worker on project x": { run: run("worker", ["owner"], "x"), sees: ["prefs", "prefsWidened", "ownProject", "sharedProject", "thisRun"] },
    "worker with a peer on project x": { run: run("worker", ["peer:p1"], "x"), sees: ["thisRun"] },
    "personal role": { run: run("general", ["owner"]), sees: ["personal", "prefs", "prefsWidened", "thisRun"] },
    // M1: a conversation in project x (its bot works in x's folder) reads x's memory too, for the owner alone.
    "personal role in project x": { run: run("general", ["owner"], "x"), sees: ["personal", "prefs", "prefsWidened", "ownProject", "sharedProject", "thisRun"] },
    "personal role in project x with a peer": { run: run("general", ["peer:p1"], "x"), sees: ["thisRun"] },
    "peer run of a dev role": { run: run("builder", ["peer:p1"], "x"), sees: ["thisRun"] },
    "a role with no recipe": { run: run("knowledge", ["owner"]), sees: [] },
  };

  const cases = Object.entries(COLUMNS).flatMap(([column, { run: who, sees }]) =>
    (Object.keys(FACTS) as Cell[]).map((cell) => ({ column, cell, who, expected: sees.includes(cell) })));

  it.each(cases)("$column: $cell visible = $expected", ({ who, cell, expected }) => {
    const { hdb, store } = open();
    const ids = Object.fromEntries((Object.entries(FACTS) as [Cell, readonly [string, readonly string[]]][])
      .map(([name, [scope, audience]]) => [name, fact(store, `zz${name}`, scope, [...audience])])) as Record<Cell, number>;
    expect(reaches(hdb, who, `zz${cell}`, ids[cell])).toBe(expected);
  });
});

describe("run audience (K-09)", () => {
  it("is {owner} for the owner's lane, the peer for a peer's job, and narrows when the owner joins", () => {
    expect(turnAudience([null, null])).toEqual(["owner"]);
    expect(turnAudience([])).toEqual(["owner"]);
    expect(turnAudience(["peer:p1"])).toEqual(["peer:p1"]);
    expect(turnAudience(["peer:p1", null])).toEqual(["owner", "peer:p1"]);
    expect(turnAudience(["someone-else"])).toEqual(["person:someone-else"]);
    expect(principalOfSender("")).toBe("person:unknown");
  });

  it("never makes a peer's run an owner-only audience", () => {
    for (const senders of [["peer:p1"], ["peer:p1", null], [null, "peer:p1", "peer:p2"], ["peer:p1", "x"]]) {
      const audience = turnAudience(senders);
      expect(isOwnerOnly(audience)).toBe(false);
      expect(audience).toContain("peer:p1");
    }
  });

  it("only narrows what is visible when the owner joins a peer's run", () => {
    const { hdb, store } = open();
    const words = { peerOnly: ["peer:p1", ["peer:p1"]], shared: ["peer:p1", ["owner", "peer:p1"]], ownRun: ["run:r-1", ["owner", "peer:p1"]] } as const;
    const ids = Object.fromEntries(Object.entries(words).map(([word, [scope, audience]]) => [word, fact(store, `yy${word}`, scope, [...audience])]));
    const visible = (audience: string[]) => Object.keys(words).filter((word) => reaches(hdb, run("lead", audience), `yy${word}`, ids[word]!));
    const alone = visible(["peer:p1"]);
    const watched = visible(["peer:p1", "owner"]);
    expect(alone).toEqual(["peerOnly", "shared", "ownRun"]);
    expect(watched).toEqual(["shared", "ownRun"]);
    expect(watched.every((word) => alone.includes(word))).toBe(true);
  });

  it("puts a peer's turns in the peer's scope, for the peer and the owner", () => {
    expect(speakerOf("peer:p1")).toEqual({ principal: "peer:p1", trust: "peer", scope: "peer:p1", audience: ["peer:p1", "owner"] });
    expect(speakerOf(null)).toEqual({ principal: "owner", trust: "owner", scope: "personal:owner", audience: ["owner"] });
    expect(speakerOf("someone-else")).toBeNull();
  });

  it("a run's project (0072) is kept with it, and inherited by a child run and by the run that redoes it", () => {
    const { hdb } = open();
    const runs = createRunStore(hdb);
    const requested = { instanceId: "acct-a", model: "model-x" };
    // A run inherits only a registered project (run-project.ts).
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('tidepool', 'Tidepool', 1)").run();
    const parent = runs.create({ kind: "delegation", requested, selectionSource: "lead", audience: ["owner"], project: "tidepool" });
    const child = runs.create({ kind: "delegation", requested, selectionSource: "lead", parentRunId: parent.id });
    const other = runs.create({ kind: "delegation", requested, selectionSource: "lead", audience: ["owner"] });
    expect(runs.project(parent.id)).toBe("tidepool");
    expect(runs.project(child.id)).toBe("tidepool");
    expect(runs.project(other.id)).toBeNull();
    runs.transition(child.id, "running");
    runs.transition(child.id, "failed", { failureClass: "unknown" });
    const redo = runs.retryWith(child.id, { requested: { instanceId: "acct-b", model: "model-x" }, selectionSource: "router_top" });
    expect(runs.project(redo.id)).toBe("tidepool");
    expect(() => hdb.db.prepare("UPDATE run_project SET project = 'lumen'").run()).toThrow(/append-only/);
    expect(() => runs.create({ kind: "delegation", requested, selectionSource: "lead", audience: ["owner"], project: "two words" })).toThrow(/one project id/);
    const unregistered = runs.create({ kind: "delegation", requested, selectionSource: "lead", audience: ["owner"], project: "lumen" });
    expect(runs.project(runs.create({ kind: "delegation", requested, selectionSource: "lead", parentRunId: unregistered.id }).id)).toBeNull();
  });

  it("is inherited by a child run and by the run that redoes it", () => {
    const { hdb } = open();
    const runs = createRunStore(hdb);
    const requested = { instanceId: "acct-a", model: "model-x" };
    const parent = runs.create({ kind: "delegation", requested, selectionSource: "lead", audience: ["peer:p1"] });
    const child = runs.create({ kind: "delegation", requested, selectionSource: "lead", parentRunId: parent.id });
    expect(runs.audience(parent.id)).toEqual(["peer:p1"]);
    expect(runs.audience(child.id)).toEqual(["peer:p1"]);
    runs.transition(child.id, "running");
    runs.transition(child.id, "failed", { failureClass: "unknown" });
    const redo = runs.retryWith(child.id, { requested: { instanceId: "acct-b", model: "model-x" }, selectionSource: "router_top" });
    expect(runs.audience(redo.id)).toEqual(["peer:p1"]);
    expect(() => hdb.db.prepare("UPDATE run_audience SET principal = 'owner'").run()).toThrow(/append-only/);
    expect(() => runs.create({ kind: "delegation", requested, selectionSource: "lead", audience: [] })).toThrow(/at least one principal/);
  });
});

describe("scopes are per principal (K-09)", () => {
  it("keeps a peer's Sam apart from the owner's Sam", () => {
    const { hdb, store } = open();
    const ownerSam = fact(store, "ledger", "personal:owner", ["owner"], "Sam");
    const peerSam = fact(store, "ledger", "peer:p1", ["owner", "peer:p1"], "Sam");
    const entities = hdb.db.prepare("SELECT id, scope FROM entity WHERE normalised_name = 'sam' ORDER BY scope").all() as { id: number; scope: string }[];
    expect(entities.map((entity) => entity.scope)).toEqual(["peer:p1", "personal:owner"]);
    expect(new Set(entities.map((entity) => entity.id)).size).toBe(2);

    const peer = retrieve(hdb.db, run("lead", ["peer:p1"]), "Sam ledger", "tool", BUDGET, { now: () => NOW });
    const ids = [...peer.candidates.fts, ...peer.candidates.entity, ...peer.candidates.walk];
    expect(ids).toContain(peerSam);
    expect(ids).not.toContain(ownerSam);
  });

  it("never gives a non-owner audience a personal or legacy scope, whatever a recipe row says", () => {
    const { hdb, store } = open();
    hdb.db.exec(`INSERT INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source) VALUES
      ('lead', 'peer', 'personal:owner', 'pinned', 'owner'), ('lead', 'peer', 'legacy:*', 'searchable', 'owner')`);
    const leaked = fact(store, "zzleak", "personal:owner", ["owner", "peer:p1"]);
    const scopes = roleScopes(hdb.db, run("lead", ["peer:p1"]));
    expect(scopes.searchable.some((scope) => scope.startsWith("personal:") || scope.startsWith("legacy:"))).toBe(false);
    expect(scopes.pinned).toEqual([]);
    expect(reaches(hdb, run("lead", ["peer:p1"]), "zzleak", leaked)).toBe(false);
  });

  it("pins what the matrix pins", () => {
    const { hdb } = open();
    expect(roleScopes(hdb.db, run("lead", ["owner"])).pinned).toEqual(["personal:owner", "work_prefs:owner"]);
    // 0078: coding bots read the owner's work preferences by default, pinned in a small index.
    expect(roleScopes(hdb.db, run("builder", ["owner"], "x")).pinned).toEqual(["work_prefs:owner"]);
    expect(roleScopes(hdb.db, run("builder", ["owner"], "x")).searchable).toEqual(["project:x", "role:builder", "run:r-1", "work_prefs:owner"]);
    expect(roleScopes(hdb.db, run("builder", ["owner"])).searchable).toEqual(["role:builder", "run:r-1", "work_prefs:owner"]);
    expect(roleScopes(hdb.db, run("worker", ["owner"], "x")).pinned).toEqual(["work_prefs:owner"]);
  });

  it("gives a peer audience only its own run and its own scope by default, in every seeded role (0078)", () => {
    const { hdb } = open();
    const seeded = hdb.db.prepare("SELECT DISTINCT role_id FROM role_knowledge_scopes WHERE source = 'seed'").all() as { role_id: string }[];
    expect(seeded.map((row) => row.role_id).sort()).toEqual(["builder", "designer", "general", "lead", "mechanical", "planner", "verifier", "worker"]);
    const peerRows = hdb.db.prepare("SELECT DISTINCT scope_pattern FROM role_knowledge_scopes WHERE audience = 'peer' AND source = 'seed'").all() as { scope_pattern: string }[];
    expect(peerRows.map((row) => row.scope_pattern).sort()).toEqual(["peer:{peer}", "run:{run}"]);
    for (const { role_id: role } of seeded) {
      const scopes = roleScopes(hdb.db, run(role, ["peer:p1"], "x"));
      expect(scopes.searchable.every((scope) => scope === "run:r-1" || scope === "peer:p1")).toBe(true);
      expect(scopes.pinned).toEqual([]);
    }
  });
});
