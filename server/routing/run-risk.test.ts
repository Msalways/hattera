// Assurance routing, slice 2: a run's task risk as stored (0081). Old runs
// read as normal (or high where the old high_risk flag was recorded), a
// redo keeps the risk of the run it redoes, and only a risk area raises a
// stored risk, never lowering it. A lead's ask in a room carries its risk to
// the run its turn starts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";
import { createRoomAsks, leadAskOf, parseAskRouting } from "./room-asks.ts";
import { createModelChangeLedger } from "./model-changes.ts";
import { createRoomTurns, resolveRoomTurn } from "./room-turns.ts";
import { DEFAULT_RISK, HIGH_RISK_ALIAS_REASON, type RunRisk } from "./risk.ts";
import { createRunStore, type NewRun } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const tempDir = () => mkdtempSync(join(tmpdir(), "omb-run-risk-"));
function open(dataDir = tempDir(), migrations = HDB_MIGRATIONS): Hdb {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", migrations });
  opened.push(hdb);
  return hdb;
}

const run = (overrides: Partial<NewRun> = {}): NewRun => ({
  kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "router_top", botId: "bot-1", roleId: "builder", ...overrides,
});
const areaRaise: RunRisk = { level: "high", source: "area", reason: "the change touches migrations/0002.sql, in risk area migrations/** (high)", raisedAt: "done", area: "migrations/**" };

describe("a run's risk in the run store", () => {
  it("is normal from default unless given, and kept as given", () => {
    const runs = createRunStore(open());
    expect(runs.create(run()).risk).toEqual(DEFAULT_RISK);
    const lead: RunRisk = { level: "high", source: "lead", reason: "moves money", raisedAt: null, area: null };
    expect(runs.get(runs.create(run({ risk: lead })).id)!.risk).toEqual(lead);
  });

  it("refuses a lead's low or high without a reason, and a raise that names no area", () => {
    const runs = createRunStore(open());
    expect(() => runs.create(run({ risk: { level: "high", source: "lead", reason: null, raisedAt: null, area: null } }))).toThrow(/needs a reason/);
    expect(() => runs.create(run({ risk: { ...areaRaise, area: null } }))).toThrow(/only by a risk area/);
    expect(() => runs.create(run({ risk: { ...areaRaise, source: "lead" } }))).toThrow(/only by a risk area/);
  });

  it("is raised by a risk area, never lowered, and only an area raises it after creation", () => {
    const runs = createRunStore(open());
    const created = runs.create(run({ risk: { level: "normal", source: "lead", reason: null, raisedAt: null, area: null } }));
    expect(runs.raiseRisk(created.id, areaRaise).risk).toEqual(areaRaise);
    // A lower or equal raise changes nothing.
    expect(runs.raiseRisk(created.id, { ...areaRaise, level: "normal", area: "docs/**" }).risk).toEqual(areaRaise);
    expect(() => runs.raiseRisk(created.id, { level: "high", source: "lead", reason: "r", raisedAt: null, area: null })).toThrow(/Only a risk area/);
  });

  it("is never lowered in SQL either", () => {
    const hdb = open();
    const runs = createRunStore(hdb);
    const created = runs.create(run({ risk: { level: "high", source: "lead", reason: "auth", raisedAt: null, area: null } }));
    expect(() => hdb.db.prepare("UPDATE runs SET risk = 'low' WHERE id = ?").run(created.id)).toThrow(/only raised/);
    expect(() => hdb.db.prepare("UPDATE runs SET risk_raised_at = 'done' WHERE id = ?").run(created.id)).toThrow(/only a risk area records a raise/);
  });

  it("is kept by a redo on another selection: the same work carries the same risk", () => {
    const runs = createRunStore(open());
    const first = runs.create(run({ risk: areaRaise }));
    runs.transition(first.id, "failed", { failureClass: "rate_limit" });
    expect(runs.retryWith(first.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery" }).risk).toEqual(areaRaise);
  });
});

describe("0081 on an existing database", () => {
  it("reads old runs as normal from default, and high from the lead where their route decision recorded the old high_risk flag", () => {
    const dataDir = tempDir();
    const before = openHdb({ dataDir, appVersion: "9.9.9", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 81) });
    const decision = (id: string, profile: object) => before.db.prepare(`INSERT INTO route_decisions (id, decided_at, role_id, requested_by_json, profile_json, constraints_json,
      policy_json, pool_version, candidates_json, excluded_json, chosen_instance_id, chosen_model, chosen_variant, chosen_tier, chosen_by, concerns_json)
      VALUES (?, 1, 'verifier', '{}', ?, '{}', '{}', 1, '[]', '[]', 'instance-a', 'model-y', '', 'standard', 'router-top', '[]')`).run(id, JSON.stringify(profile));
    decision("d-risky", { highRisk: true, complexity: "high" });
    decision("d-plain", { complexity: "low" });
    const insert = (id: string, decisionId: string | null) => before.db.prepare(`INSERT INTO runs (id, root_run_id, kind, principal_id, place_id, requested_json, route_decision_id,
      selection_source, status, boot_id, created_at, updated_at) VALUES (?, ?, 'delegation', 'owner', 'host', '{"instanceId":"instance-a","model":"model-y","frozen":true}', ?,
      'router_top', 'succeeded', ?, 1, 1)`).run(id, id, decisionId, before.bootId);
    insert("run-risky", "d-risky");
    insert("run-plain", "d-plain");
    insert("run-bare", null);
    before.close();

    const runs = createRunStore(open(dataDir));
    expect(runs.get("run-risky")!.risk).toEqual({ level: "high", source: "lead", reason: HIGH_RISK_ALIAS_REASON, raisedAt: null, area: null });
    expect(runs.get("run-plain")!.risk).toEqual(DEFAULT_RISK);
    expect(runs.get("run-bare")!.risk).toEqual(DEFAULT_RISK);
  });
});

describe("a lead's ask in a room carries its risk", () => {
  it("takes risk and risk_reason with the same rules as delegate, and nothing else of the old alias", () => {
    expect(parseAskRouting({ risk: "high", riskReason: "rotates the signing keys" })).toEqual({ ok: true, value: { risk: { risk: "high", reason: "rotates the signing keys" } } });
    expect(parseAskRouting({ risk: "high" })).toMatchObject({ ok: false, error: expect.stringContaining("needs a one-line risk_reason") });
    expect(parseAskRouting({ risk: "urgent" })).toMatchObject({ ok: false, error: expect.stringContaining("risk is low, normal or high") });
    expect(parseAskRouting({})).toEqual({ ok: true, value: null });
  });

  it("is kept on the ask's row and on the run its turn starts, even when the owner's override picks the model", () => {
    const hdb = open();
    const asks = createRoomAsks(hdb.db, createRouteDecisionStore(hdb));
    const base = { askId: "a1", groupId: "g", threadId: "t", botId: "b", askedBy: "lead", selection: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead" as const, reason: null };
    const risky = asks.record({ ...base, nodeId: "n1", risk: { risk: "high", reason: "rotates the signing keys" } }, null);
    expect(risky.risk).toEqual({ risk: "high", reason: "rotates the signing keys" });
    // An ask recorded without one is normal.
    expect(asks.record({ ...base, nodeId: "n2" }, null).risk).toEqual({ risk: "normal" });
    const expected: RunRisk = { level: "high", source: "lead", reason: "rotates the signing keys", raisedAt: null, area: null };
    expect(leadAskOf(risky).risk).toEqual(expected);
    expect(leadAskOf(asks.get("n2")!).risk).toEqual(DEFAULT_RISK);
    const fallback = { kind: "bot_default" as const, selection: { instanceId: "instance-a", model: "model-y" } };
    expect(resolveRoomTurn({ override: null, leadAsk: leadAskOf(risky), fallback }).risk).toEqual(expected);
    expect(resolveRoomTurn({ override: { instanceId: "instance-b", model: "model-z" }, leadAsk: leadAskOf(risky), fallback })).toMatchObject({ source: "owner_override", risk: expected });
    const runs = createRunStore(hdb);
    const turns = createRoomTurns({ db: hdb.db, runs, ledger: createModelChangeLedger(hdb), askStarted: (nodeId, runId) => asks.noteStarted(nodeId, runId) });
    const started = turns.start("t", "b", turns.plan("t", "b", fallback, leadAskOf(risky)));
    expect(runs.get(started!.id)!.risk).toEqual(expected);
  });
});
