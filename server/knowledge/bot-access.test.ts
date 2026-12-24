// Memory eval fix M8: memory access per bot, chosen by the owner, in every
// read path. Each test opens hattera.db in its own temporary data folder and
// writes synthetic facts through the store.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { botMemoryAccess, botMemoryAccessLog, BotAccessError, parseGrants, resetBotMemoryAccess, setBotMemoryAccess, type MemoryGrant } from "./bot-access.ts";
import { buildEnvelope } from "./envelope.ts";
import { createPinnedMemory } from "./pinned.ts";
import { retrieve } from "./retrieve.ts";
import { createKnowledgeStore, type NewFact } from "./store.ts";
import { createKnowledgeTools } from "./tools.ts";

const NOW = Date.UTC(2026, 11, 15);
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(dataDir = mkdtempSync(join(tmpdir(), "omb-bot-access-"))) {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", now: () => new Date(1_000) });
  opened.push(hdb);
  const store = createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 });
  const entity = (kind: "principal" | "project", name: string, scope: string) => store.addEntity({ kind, name, scope }, "system:test");
  const owner = entity("principal", "owner", "personal:owner");
  const tidepool = entity("project", "Tidepool", "project:tidepool");
  const fact = (subject: number, statement: string, scope: string, extra: Partial<NewFact> = {}) => store.addFact({
    subjectEntityId: subject, predicate: "note", object: { literal: "x" }, statement, scope, audience: ["owner"],
    status: "active", confidence: 0.9, trust: "owner", ...extra,
  }, [], "owner");
  const home = fact(owner, "The owner lives in Antwerp.", "personal:owner");
  const allergy = fact(owner, "The owner is allergic to penicillin.", "personal:owner", { sensitivity: "health" });
  const tabs = fact(owner, "The owner prefers tabs over spaces.", "work_prefs:owner");
  const bug = fact(tidepool, "Tidepool's calendar view shows bookings one day early in New York.", "project:tidepool");
  return { hdb, store, ids: { home, allergy, tabs, bug } };
}

const grant = (scope: string, extra: Partial<MemoryGrant> = {}): MemoryGrant => ({ audience: "owner", scope, mode: "searchable", sensitive: false, ...extra });
const set = (hdb: Hdb, botId: string, role: string, grants: MemoryGrant[]) => setBotMemoryAccess(hdb.db, { botId, role, grants, actor: "owner", at: NOW });

/** What each read path gives a bot: its pinned core, a run envelope, and
 * knowledge_search and knowledge_get in its session. */
function reads(hdb: Hdb, store: ReturnType<typeof createKnowledgeStore>, botId: string, role: string, query: string, refs: readonly string[] = []) {
  const now = () => NOW;
  const pinned = createPinnedMemory(hdb.db, { now }).sessionCore({ key: `${botId}/thread/engine`, botId, fresh: true, role, audience: ["owner"] });
  const tools = createKnowledgeTools(hdb.db, store, { now });
  const search = tools.search(botId, "thread", query);
  const got = refs.map((ref) => tools.get(botId, "thread", ref));
  const envelope = buildEnvelope(hdb.db, { runId: `run-${botId}-${role}`, botId, role: role === "lead" ? "general" : role, audience: ["owner"], asOf: NOW, brief: { goal: query }, knowledgeTools: true }, { now });
  const text = (result: { ok: boolean } & ({ text: string } | { error: string })) => ("text" in result ? result.text : result.error);
  return { pinned: pinned.text, search: text(search), get: got.map(text).join("\n"), envelope: envelope.text };
}

describe("memory access per bot (memory eval fix M8)", () => {
  it("a bot the owner has not set reads its role's default", () => {
    const { hdb, store } = open();
    const lead = reads(hdb, store, "juniper", "lead", "Where does the owner live?");
    expect(lead.pinned).toContain("The owner lives in Antwerp.");
    expect(lead.pinned).toContain("penicillin");
    expect(botMemoryAccess(hdb.db, "juniper", "lead")).toMatchObject({ custom: false, role: "lead" });
    expect(botMemoryAccess(hdb.db, "juniper", "lead").grants).toContainEqual({ audience: "owner", scope: "personal:owner", mode: "pinned", sensitive: true });
  });

  it("a personal bot's default pins personal memory but no sensitive fact until the owner grants it", () => {
    const { hdb, store } = open();
    const assistant = reads(hdb, store, "atlas", "general", "Where does the owner live, any allergy?");
    expect(assistant.pinned).toContain("The owner lives in Antwerp.");
    expect(assistant.pinned).not.toContain("penicillin");
    expect(botMemoryAccess(hdb.db, "atlas", "general").grants).toContainEqual({ audience: "owner", scope: "personal:owner", mode: "pinned", sensitive: false });
  });

  it("a coding or worker bot's default reads the owner's work preferences, its project, its role and its run, never personal memory", () => {
    const { hdb } = open();
    const read = (role: string, query: string) => retrieve(hdb.db, { kind: "session", id: `s-${role}`, role, botId: `dev-${role}`, audience: ["owner"], project: "tidepool", asOf: NOW },
      query, "tool", { maxFacts: 10, maxTokens: 1_500 }).text;
    for (const role of ["worker", "builder", "planner", "designer", "verifier", "mechanical"]) {
      expect(read(role, "calendar view bookings Tidepool")).toContain("calendar view");
      const personal = read(role, "Where does the owner live? Antwerp penicillin tabs spaces");
      expect(personal).not.toContain("Antwerp");
      expect(personal).not.toContain("penicillin");
      // Owner decision (2026-12-18): work preferences need no grant; a peer gets only its own run.
      expect(personal).toContain("tabs");
      expect(botMemoryAccess(hdb.db, `dev-${role}`, role).grants.map((grant) => `${grant.audience} ${grant.scope.split(":")[0]}`).sort())
        .toEqual(["owner project", "owner role", "owner run", "owner work_prefs", "peer run"]);
    }
  });

  it("keeps every grant the owner set before the least-privilege defaults (0077)", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-bot-access-0077-"));
    const before = openHdb({ dataDir, appVersion: "9.9.9", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 77) });
    const chosen = [grant("personal:owner", { mode: "pinned", sensitive: true }), grant("work_prefs:owner")];
    setBotMemoryAccess(before.db, { botId: "dev", role: "builder", grants: chosen, actor: "owner", at: NOW });
    before.close();
    const { hdb } = open(dataDir);
    expect(botMemoryAccess(hdb.db, "dev", "builder")).toMatchObject({ custom: true, grants: expect.arrayContaining(chosen) });
    const read = retrieve(hdb.db, { kind: "session", id: "s-dev", role: "builder", botId: "dev", audience: ["owner"], asOf: NOW },
      "allergic penicillin", "tool", { maxFacts: 10, maxTokens: 1_500 }).text;
    expect(read).toContain("penicillin");
  });

  it("keeps every explicit grant and owner-written recipe row when peer defaults narrow (0078)", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-bot-access-0078-"));
    const before = openHdb({ dataDir, appVersion: "9.9.9", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 78) });
    const chosen = [grant("work_prefs:owner"), grant("project:{project}", { audience: "peer" })];
    setBotMemoryAccess(before.db, { botId: "dev", role: "worker", grants: chosen, actor: "owner", at: NOW });
    before.db.prepare("INSERT OR REPLACE INTO role_knowledge_scopes (role_id, audience, scope_pattern, mode, source) VALUES ('lead', 'peer', 'project:*', 'searchable', 'owner')").run();
    before.close();
    const { hdb } = open(dataDir);
    expect(botMemoryAccess(hdb.db, "dev", "worker")).toMatchObject({ custom: true, grants: expect.arrayContaining(chosen) });
    expect(hdb.db.prepare("SELECT source FROM role_knowledge_scopes WHERE role_id = 'lead' AND audience = 'peer' AND scope_pattern = 'project:*'").get()).toEqual({ source: "owner" });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM role_knowledge_scopes WHERE role_id = 'worker' AND audience = 'peer' AND scope_pattern = 'project:{project}'").get()).toEqual({ n: 0 });
  });

  it("a personal bot granted a project reads it in search, get and its envelope, which its role's default never gives it", () => {
    const { hdb, store, ids } = open();
    const before = reads(hdb, store, "atlas", "general", "calendar bug in Tidepool", [`f:${ids.bug}`]);
    expect(before.search).not.toContain("calendar view");
    expect(before.get).toBe(`not found: f:${ids.bug}`);
    expect(before.envelope).not.toContain("calendar view");

    set(hdb, "atlas", "general", [grant("personal:owner", { mode: "pinned" }), grant("project:tidepool")]);
    const after = reads(hdb, store, "atlas", "general", "calendar bug in Tidepool", [`f:${ids.bug}`]);
    expect(after.search).toContain("calendar view");
    expect(after.get).toContain("calendar view");
    expect(after.envelope).toContain("calendar view");
    // Personal facts still pinned; the health fact was not granted with its sensitive facts.
    expect(after.pinned).toContain("The owner lives in Antwerp.");
    expect(after.pinned).not.toContain("penicillin");
  });

  it("a lead narrowed to work preferences reads no personal fact in any path, and sensitive facts need their own grant", () => {
    const { hdb, store, ids } = open();
    set(hdb, "juniper", "lead", [grant("work_prefs:owner", { mode: "pinned" })]);
    const narrowed = reads(hdb, store, "juniper", "lead", "Where does the owner live, any allergy?", [`f:${ids.home}`, `f:${ids.allergy}`]);
    expect(narrowed.pinned).toContain("tabs");
    for (const text of Object.values(narrowed)) {
      expect(text).not.toContain("Antwerp");
      expect(text).not.toContain("penicillin");
    }

    set(hdb, "juniper", "lead", [grant("personal:owner", { mode: "pinned" })]);
    expect(reads(hdb, store, "juniper", "lead", "allergy penicillin", [`f:${ids.allergy}`]).get).toBe(`not found: f:${ids.allergy}`);
    set(hdb, "juniper", "lead", [grant("personal:owner", { mode: "pinned", sensitive: true })]);
    const sensitive = reads(hdb, store, "juniper", "lead", "allergy penicillin", [`f:${ids.allergy}`]);
    expect(sensitive.pinned).toContain("penicillin");
    expect(sensitive.get).toContain("penicillin");
  });

  it("a dev role's default reads no sensitive fact in its project; a grant with sensitive facts does", () => {
    const { hdb, store } = open();
    const tidepool = (hdb.db.prepare("SELECT id FROM entity WHERE canonical_name = 'Tidepool'").get() as { id: number }).id;
    store.addFact({ subjectEntityId: tidepool, predicate: "note", object: { literal: "x" }, statement: "Tidepool's tester Ana has epilepsy, so no flashing animations.",
      scope: "project:tidepool", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", sensitivity: "health" }, [], "owner");
    const run = (botId: string) => retrieve(hdb.db, { kind: "run", id: `run-${botId}`, role: "builder", botId, audience: ["owner"], project: "tidepool", asOf: NOW },
      "flashing animations epilepsy", "envelope", { maxFacts: 10, maxTokens: 1_500 }).text;
    expect(run("tidepool-dev")).not.toContain("epilepsy");
    set(hdb, "tidepool-dev", "builder", [grant("project:{project}", { sensitive: true })]);
    expect(run("tidepool-dev")).toContain("epilepsy");
  });

  it("a grant for the owner's conversations does not reach a peer's; a peer grant never opens personal memory", () => {
    const { hdb, store } = open();
    const tidepool = (hdb.db.prepare("SELECT id FROM entity WHERE canonical_name = 'Tidepool'").get() as { id: number }).id;
    store.addFact({ subjectEntityId: tidepool, predicate: "note", object: { literal: "x" }, statement: "Tidepool ships on Fridays.",
      scope: "project:tidepool", audience: ["owner", "peer:sam"], status: "active", confidence: 0.9, trust: "owner" }, [], "owner");
    const peerRun = (botId: string) => retrieve(hdb.db, { kind: "session", id: `s-${botId}`, role: "general", botId, audience: ["peer:sam"], asOf: NOW },
      "When does Tidepool ship?", "tool", { maxFacts: 8, maxTokens: 1_000 }).text;
    set(hdb, "atlas", "general", [grant("project:tidepool")]);
    expect(peerRun("atlas")).not.toContain("Fridays");
    set(hdb, "atlas", "general", [grant("project:tidepool"), grant("project:tidepool", { audience: "peer" })]);
    expect(peerRun("atlas")).toContain("Fridays");
    expect(() => parseGrants([{ audience: "peer", scope: "personal:owner", mode: "searchable" }])).toThrow(BotAccessError);
  });

  it("logs every change with the grants before and after, and a reset goes back to the role's default", () => {
    const { hdb, store } = open();
    set(hdb, "juniper", "lead", [grant("work_prefs:owner", { mode: "pinned" })]);
    const reset = resetBotMemoryAccess(hdb.db, { botId: "juniper", role: "lead", actor: "owner", at: NOW + 1 });
    expect(reset.custom).toBe(false);
    expect(reads(hdb, store, "juniper", "lead", "Where does the owner live?").pinned).toContain("Antwerp");
    expect(botMemoryAccessLog(hdb.db, "juniper")).toEqual([
      { at: NOW + 1, actor: "owner", action: "reset", before: [grant("work_prefs:owner", { mode: "pinned" })], after: [] },
      { at: NOW, actor: "owner", action: "set", before: [], after: [grant("work_prefs:owner", { mode: "pinned" })] },
    ]);
    expect(() => hdb.db.prepare("DELETE FROM bot_knowledge_access_log").run()).toThrow(/append-only/);
  });

  it("checks the grants it is sent", () => {
    expect(parseGrants([{ audience: "owner", scope: "project:{project}", mode: "searchable" }])).toEqual([grant("project:{project}")]);
    for (const bad of [
      "nope", [{ audience: "all", scope: "personal:owner", mode: "pinned" }], [{ audience: "owner", scope: "secrets:all", mode: "pinned" }],
      [{ audience: "owner", scope: "project:a b", mode: "pinned" }], [{ audience: "owner", scope: "project:{owner}", mode: "pinned" }],
      [{ audience: "owner", scope: "project:x", mode: "always" }], [grant("project:x"), grant("project:x")],
    ]) expect(() => parseGrants(bad), JSON.stringify(bad)).toThrow(BotAccessError);
  });
});
