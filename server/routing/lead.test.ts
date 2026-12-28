// P1-17 acceptance on the routing spine, without the harness: the lead's
// backup list in action and the switch back at the reset. The end to end
// claims are in lead.e2e.test.ts. Neutral placeholders only (P1-02).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { planLeadTurn } from "./lead.ts";
import { planRoomTurn, type RoutingSpine, type SessionRoute } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { LeadWaitError } from "./lead.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { sayYesToAll } from "../testing/pool-admission.ts";

afterEach(() => {
  stopRoutingSpine();
  vi.useRealTimers();
});

const ACCOUNTS = ["acct-lead", "acct-b1", "acct-b2"];
const engine = (instanceId: string, ready = true): SelectableInstance => ({
  instanceId, driverKind: `${instanceId}-driver`, snapshot: ready ? { state: "available", authenticated: true } : { state: "unavailable", authenticated: false, reason: "signed out" },
  models: { default: "model-x", options: [{ id: "model-x", label: "model-x" }] },
});
const pick = (instanceId: string) => ({ instanceId, model: "model-x" });
const context = { chiefBotIds: ["chief"] };

function leadSpine(backups: string[]): RoutingSpine {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-lead-")), appVersion: "1.2.3" });
  const engines = ACCOUNTS.map((instanceId) => engine(instanceId));
  spine.pool.sync(engines);
  sayYesToAll(spine.pool, engines);
  spine.roles.setLead({ selection: pick("acct-lead"), backups: backups.map(pick) }, { pool: spine.pool.list(engines), facts: () => ({ effortLevels: null, variants: [] }) });
  return spine;
}
const turnRows = (spine: RoutingSpine) => spine.modelChanges.list({ scope: "lead", scopeId: "turn" });

describe("the lead's backup list in action (P1-17)", () => {
  it("constant limited until T, backups [B1, B2], B1 not ready: the turn runs on B2; one row; one notice line", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const spine = leadSpine(["acct-b1", "acct-b2"]);
    const until = Date.now() + 2 * 3_600_000;
    spine.quota.recordLimitError("acct-lead", { message: "usage limit reached", resetsAt: until });
    const pool = spine.pool.list([engine("acct-lead"), engine("acct-b1", false), engine("acct-b2")]);

    const turn = spine.leadTurns.forTurn("chief", pool, context);
    expect(turn).toMatchObject({ kind: "run", selection: pick("acct-b2") });
    expect(turn?.notice).toContain(`out of quota until ${new Date(until).toISOString()}`);
    expect(turn?.notice).toContain("backup 2 (acct-b2 · model-x)");
    expect(turnRows(spine)).toEqual([expect.objectContaining({ scope: "lead", source: "recovery", from: pick("acct-lead"), to: pick("acct-b2") })]);
    // The next turn stays there quietly: no row, no line.
    expect(spine.leadTurns.forTurn("chief", pool, context)).toEqual({ kind: "run", selection: pick("acct-b2"), notice: null });
    expect(turnRows(spine)).toHaveLength(1);
    // The owner's list and the lead's constant are untouched.
    expect(spine.roles.lead(pool)).toMatchObject({ selection: pick("acct-lead"), backups: [pick("acct-b1"), pick("acct-b2")] });

    // The clock passes T: the next turn runs on the constant; one row back.
    vi.setSystemTime(until + 1);
    const back = spine.leadTurns.forTurn("chief", spine.pool.list([engine("acct-lead"), engine("acct-b1", false), engine("acct-b2")]), context);
    expect(back).toMatchObject({ kind: "run", selection: pick("acct-lead"), notice: expect.stringContaining("back on it") });
    expect(turnRows(spine)).toHaveLength(2);
    expect(turnRows(spine)[1]).toMatchObject({ source: "recovery", from: pick("acct-b2"), to: pick("acct-lead") });
  });

  it("empty backup list: no turn starts; one owner notice with T", () => {
    const spine = leadSpine([]);
    const until = Date.now() + 3_600_000;
    spine.quota.recordLimitError("acct-lead", { message: "usage limit reached", resetsAt: until });
    const pool = spine.pool.list(ACCOUNTS.map((instanceId) => engine(instanceId)));
    const first = spine.leadTurns.forTurn("chief", pool, context);
    expect(first).toMatchObject({ kind: "wait", until, notice: expect.stringContaining(new Date(until).toISOString()) });
    expect(first?.notice).toContain("the backup list is empty");
    expect(spine.leadTurns.forTurn("chief", pool, context)).toMatchObject({ kind: "wait", until, notice: null });
    expect(turnRows(spine)).toEqual([]);
  });

  it("only the lead's turns, and only once the owner set its selection", () => {
    const spine = leadSpine(["acct-b2"]);
    const pool = spine.pool.list(ACCOUNTS.map((instanceId) => engine(instanceId)));
    expect(spine.leadTurns.forTurn("worker", pool, context)).toBeNull();
    expect(spine.leadTurns.routes("worker", context)).toBe(false);
    expect(spine.leadTurns.routes("chief", context)).toBe(true);
    expect(spine.leadTurns.forTurn("chief", pool, context)).toEqual({ kind: "run", selection: pick("acct-lead"), notice: null });
    spine.roles.setLead({ selection: null }, { pool, facts: () => ({ effortLevels: null, variants: [] }) });
    expect(spine.leadTurns.forTurn("chief", pool, context)).toBeNull();
  });

  it("the plan reads only the owner's constant and backups: no other fallback is an input", () => {
    const blocked = (until: number | null) => ({ why: "out of quota", until, limit: true });
    expect(planLeadTurn({ constant: pick("a"), backups: [pick("b")], inUse: null, blocked: (selection) => (selection.instanceId === "a" ? blocked(5) : null) }))
      .toMatchObject({ kind: "run", backup: 0, switched: true });
    expect(planLeadTurn({ constant: pick("a"), backups: [pick("b")], inUse: null, blocked: () => blocked(null) })).toMatchObject({ kind: "wait", until: null });
    // Only a limit ends by itself; with none, there is nothing to wait for.
    const gone = { why: "the yes was taken back", until: null, limit: false };
    expect(planLeadTurn({ constant: pick("a"), backups: [pick("b")], inUse: null, blocked: () => gone })).toEqual({ kind: "choose", constantBlocked: gone });
    expect(planLeadTurn({ constant: pick("a"), backups: [pick("b")], inUse: null, blocked: (selection) => (selection.instanceId === "a" ? gone : blocked(9)) })).toMatchObject({ kind: "wait", until: 9 });
    expect(planLeadTurn({ constant: pick("a"), backups: [pick("b")], inUse: null, blocked: (selection) => blocked(selection.instanceId === "a" ? null : 9) })).toMatchObject({ kind: "wait", until: 9 });
  });
});

describe("the lead's group turns run on the lead selection too (P1-17)", () => {
  const route = (spine: RoutingSpine, engines: SelectableInstance[]): SessionRoute => ({
    world: () => ({ pool: spine.pool.list(engines), engines: [], models: () => null, quota: UNKNOWN_HEADROOM, now: Date.now() }),
    roles: (current) => current.roles.list(context),
    waitsForYes: () => false,
    chiefBotIds: context.chiefBotIds,
  });
  const botDefault = { instanceId: "acct-own", model: "model-own" };

  it("a room turn of the lead, a goal coordinator's for one, runs on the owner's lead selection, never its bot's model", () => {
    const spine = leadSpine(["acct-b2"]);
    const engines = ACCOUNTS.map((instanceId) => engine(instanceId));
    expect(planRoomTurn("room-thread", "chief", botDefault, route(spine, engines))).toEqual({ selection: pick("acct-lead"), source: "lead" });
    // Its own default only once the owner clears the lead selection.
    spine.roles.setLead({ selection: null }, { pool: spine.pool.list(engines), facts: () => ({ effortLevels: null, variants: [] }) });
    expect(planRoomTurn("room-thread", "chief", botDefault, route(spine, engines))).toEqual({ selection: botDefault, source: "bot_default" });
  });

  it("moves to a backup with one notice, and waits, never on its bot's model, when nothing can run", () => {
    const spine = leadSpine(["acct-b2"]);
    const until = Date.now() + 3_600_000;
    spine.quota.recordLimitError("acct-lead", { message: "usage limit reached", resetsAt: until });
    const engines = ACCOUNTS.map((instanceId) => engine(instanceId));
    expect(planRoomTurn("room-thread", "chief", botDefault, route(spine, engines))).toEqual({ selection: pick("acct-b2"), source: "lead", notice: expect.stringContaining("backup 1 (acct-b2 · model-x)") });
    spine.quota.recordLimitError("acct-b2", { message: "usage limit reached", resetsAt: until });
    expect(() => planRoomTurn("room-thread", "chief", botDefault, route(spine, engines))).toThrow(LeadWaitError);
    // A wait is the owner's limits, not a store failure.
    expect(spine.modelChanges.list({ scope: "lead", scopeId: "turn" })).toHaveLength(1);
  });
});
